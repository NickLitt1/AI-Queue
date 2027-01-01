// Which agent runs a job when the dispatch says `auto`. Pure: bin/choose-agent.mjs does the I/O.
//
// Only agents in the preference list with a runner online are considered. One with an idle runner
// wins, and jobs already queued for it count against those idle runners, so a burst spreads out.
// When several still have room, the one with the most usage budget left wins if that number is
// known (the governor's pace: `gap` is how far past the week's target, so budget left is `-gap`);
// an unknown budget loses to a known one, and with no numbers the first agent in the list wins.
// When every candidate is busy, the shortest queue wins. Over AIQ_REPO_MAX_ACTIVE, that agent is
// skipped; when every candidate is over, the limit is ignored and the job still queues.
// A fix round passes `stay` and keeps that agent. Anything that can't be decided returns the
// fallback (Claude) with a warning, and never throws.
//
// GitHub creates a job that `needs` another only after that dependency finishes, so a run whose
// choose job is done and whose Board: Ready job is still queued has no agent job yet. A reservation
// (recorded by the choose job) counts until an agent job appears. A named agent's choose job is
// skipped, and GitHub does not evaluate that job's name, so the agent is read from the run title
// (`[agent=name]`, set by the workflow's run-name) until that job appears. The agent job is the
// called job named `agent / …`, not `agent / Board: Ready`, whatever labels it runs on. Review
// jobs count the same way once their agent job exists.
import { DEFAULT_AGENT, MODEL_RE, NAME_RE, resolveAgent } from "./agents.mjs";
import { parseMarkers } from "./pr-watch.mjs";

const oneLine = (s) => String(s ?? "").replace(/\s+/g, " ").trim();

function validName(name) {
  return typeof name === "string" && name !== "auto" && NAME_RE.test(name) ? name : "";
}

/** Preference order, dropping blanks, `auto`, bad names and duplicates. */
export function agentList(agents) {
  const out = [];
  const seen = new Set();
  for (const a of Array.isArray(agents) ? agents : String(agents ?? "").split(",")) {
    const n = validName(String(a ?? "").trim());
    if (!n || seen.has(n)) continue;
    seen.add(n);
    out.push(n);
  }
  return out;
}

function fmt(n) {
  const r = Math.round(Number(n) * 10) / 10;
  return Object.is(r, -0) ? "0" : String(r);
}

function numOr0(n) {
  return typeof n === "number" && Number.isFinite(n) && n > 0 ? n : 0;
}

/**
 * What `fromJSON` + `runs-on` accept: a JSON string (one label) or a JSON array of strings.
 * No character-class filter: GitHub's own path doesn't have one, and `runs-on` is case-insensitive.
 * Returns null when the value is empty or not one of those shapes.
 */
export function labelsFromRunsOn(raw) {
  if (raw == null || String(raw).trim() === "") return null;
  try {
    const v = JSON.parse(raw);
    if (typeof v === "string" && v.trim() !== "") return [v];
    if (Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === "string" && x.trim() !== "")) return v.slice();
  } catch {
    /* not JSON: the workflow's fromJSON would fail too, so the caller uses the default */
  }
  return null;
}

function defaultLabels(agent) {
  if (agent === "grok") return ["grok-agent"];
  if (agent && agent !== "claude" && agent !== "auto" && validName(agent)) return [`${agent}-agent`];
  return ["claude-agent"];
}

/** The variable the workflow uses for this agent, or "" when the labels are `<agent>-agent`. */
function configuredRaw(agent, { claude = "", grok = "" } = {}) {
  if (agent === "grok") return grok ?? "";
  if (!agent || agent === "claude" || agent === "auto" || !validName(agent)) return claude ?? "";
  return "";
}

function runsOnSpec(agent, opts) {
  const dflt = defaultLabels(agent);
  const raw = configuredRaw(agent, opts);
  const labels = labelsFromRunsOn(raw);
  if (!labels) return { labels: dflt, output: JSON.stringify(dflt) };
  const text = String(raw).trim();
  // A pretty-printed value would break GITHUB_OUTPUT's one-line records. One line passes through
  // unchanged, so a JSON string stays a string (`runs-on` accepts both).
  return { labels, output: text.includes("\n") ? JSON.stringify(labels) : text };
}

/**
 * Runner labels for an agent, the same rules as the control repo's agent.yml: Claude uses
 * `AIQ_RUNNER_LABELS` (default `["claude-agent"]`), Grok uses `AIQ_GROK_RUNNER_LABELS`, anything
 * else `["<agent>-agent"]`. A value `fromJSON` would reject falls back to that default.
 */
export function runnerLabelsFor(agent, opts = {}) {
  return runsOnSpec(agent, opts).labels;
}

/** The `runner_labels` output: the configured value unchanged when `runs-on` would accept it. */
export function runnerLabelsOutput(agent, opts = {}) {
  return runsOnSpec(agent, opts).output;
}

function labelNames(labels) {
  const out = [];
  for (const l of labels ?? []) {
    const name = typeof l === "string" ? l : l?.name;
    if (typeof name === "string" && name) out.push(name);
  }
  return out;
}

/** `runs-on` compares labels without regard to case. */
function hasEveryLabel(have, need) {
  const set = new Set(have.map((n) => n.toLowerCase()));
  return need.every((l) => typeof l === "string" && l !== "" && set.has(l.toLowerCase()));
}

/** The first agent in `labelsByAgent` (preference order) whose labels are all on `labels`. */
export function agentForLabels(labels, labelsByAgent) {
  const have = labelNames(labels);
  for (const [agent, need] of Object.entries(labelsByAgent ?? {})) {
    if (need?.length && hasEveryLabel(have, need)) return agent;
  }
  return "";
}

/**
 * Online and busy runners per agent. A runner counts for every agent whose labels it carries
 * (a runner labelled for two agents can take either job). Offline runners count for neither.
 * @param rows `{ status, busy, labels }` from the runners API (`labels` as names or `{name}`)
 * @param labelsByAgent agent -> required label names, in preference order
 */
export function runnersByAgent(rows, labelsByAgent) {
  const out = {};
  for (const agent of Object.keys(labelsByAgent ?? {})) out[agent] = { online: 0, busy: 0 };
  for (const r of rows ?? []) {
    if (String(r?.status ?? "").toLowerCase() !== "online") continue;
    const have = labelNames(r.labels);
    for (const [agent, need] of Object.entries(labelsByAgent ?? {})) {
      if (!need?.length || !hasEveryLabel(have, need)) continue;
      out[agent].online++;
      if (r.busy) out[agent].busy++;
    }
  }
  return out;
}

/** `owner/name` out of an agent.yml run title (`agent owner/name #12 [agent=grok]`, `fix-round owner/name PR #4`). */
export function repoFromTitle(title) {
  const m = String(title ?? "").match(/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+/);
  return m ? m[0] : "";
}

const WAITING = new Set(["queued", "waiting", "pending", "requested"]);

/** Job name the choose job wears when GitHub evaluated it. A skipped job keeps the raw expression. */
export const CHOOSE_JOB_NAME = /^Choose agent \[agent=([a-z0-9][a-z0-9-]{0,31})\]$/;

/** The agent in a run title (`… [agent=name]`), last one wins. `auto` is not an agent. */
export function agentFromRunTitle(title) {
  let found = "";
  for (const m of String(title ?? "").matchAll(/\[agent=([a-z0-9][a-z0-9-]{0,31})\]/g)) found = m[1];
  return found;
}

/**
 * GitHub lists a job from the called `agent` workflow as `agent / <job>`.
 * `agent / Board: Ready` runs first and is not the agent job.
 */
function isAgentWorkJob(name) {
  const n = String(name ?? "");
  return n.startsWith("agent / ") && !n.startsWith("agent / Board: ");
}

/**
 * True once the run has its agent job, whatever labels that job runs on, or any job on an
 * agent's runners (queued, running or finished).
 */
export function runClaimsAgent(run, labelsByAgent) {
  return (run?.jobs ?? []).some((job) => isAgentWorkJob(job?.name) || agentForLabels(job?.labels, labelsByAgent));
}

/**
 * The agent a run is holding a runner for before its agent job exists.
 * A reservation wins (that is the pick). Otherwise the run title, which is evaluated even when the
 * choose job is skipped. The choose job's name is a fallback for a name GitHub did evaluate; a
 * skipped job keeps the raw `${{ }}` text, which does not match. `auto` is not an agent, so an auto
 * pick with no reservation holds nothing: the title says `auto` and the reservation says which agent.
 */
function heldAgent(run, labelsByAgent, reserved) {
  if (reserved && labelsByAgent?.[reserved.agent]) return reserved.agent;
  const fromTitle = agentFromRunTitle(run?.title);
  if (fromTitle && labelsByAgent?.[fromTitle]) return fromTitle;
  for (const job of run?.jobs ?? []) {
    const m = String(job?.name ?? "").match(CHOOSE_JOB_NAME);
    if (m && labelsByAgent?.[m[1]]) return m[1];
  }
  return "";
}

/**
 * Queued jobs per agent, and queued-or-running jobs for one target repo per agent.
 * `runs` is `{ id, title, jobs: [{ status, labels, name }] }`. `skipRunId` is the choosing run itself.
 * An in-progress job is busy on a runner, so it is not also counted as queued.
 * `reservations` is `{ runId, agent, repo }`. One counts only while that run has no agent job yet,
 * so a finished choose plus a queued Ready job still occupies the agent it picked.
 * A named run with no reservation is counted from its title (`[agent=name]`) until its agent job
 * exists (`agent / …`, not `agent / Board: Ready`). A job pinned to other labels is not still
 * queued for the agent, and it does not count toward the repo's limit on that agent.
 */
export function countAgentJobs(runs, labelsByAgent, repo, skipRunId = "", reservations = []) {
  const queued = {};
  const repoActive = {};
  for (const agent of Object.keys(labelsByAgent ?? {})) {
    queued[agent] = 0;
    repoActive[agent] = 0;
  }
  const want = String(repo ?? "").toLowerCase();
  const reserved = new Map();
  for (const res of reservations ?? []) {
    const agent = validName(res?.agent);
    if (!agent || res?.runId == null || String(res.runId) === "") continue;
    reserved.set(String(res.runId), { agent, repo: String(res.repo ?? "") });
  }
  const seen = new Set();
  const skip = skipRunId !== "" && skipRunId != null ? String(skipRunId) : "";
  const addHold = (agent, mine) => {
    if (queued[agent] === undefined) return;
    queued[agent]++;
    if (mine) repoActive[agent]++;
  };
  for (const run of runs ?? []) {
    const id = run?.id == null ? "" : String(run.id);
    if (id) seen.add(id);
    if (skip && id === skip) continue;
    const mine = want !== "" && repoFromTitle(run?.title).toLowerCase() === want;
    let sawAgent = false;
    for (const job of run?.jobs ?? []) {
      const agent = agentForLabels(job?.labels, labelsByAgent);
      if (!agent) continue;
      sawAgent = true;
      const status = String(job?.status ?? "").toLowerCase();
      const waiting = WAITING.has(status);
      if (waiting) queued[agent]++;
      if (mine && (waiting || status === "in_progress")) repoActive[agent]++;
    }
    if (sawAgent) continue;
    // The agent job is already on this run, on labels that are not an agent's. The title and any
    // reservation only cover the gap before that job exists. Once it does, it is not queued for
    // the agent's runners (it was pinned elsewhere) and does not take one of the repo's slots.
    if ((run?.jobs ?? []).some((job) => isAgentWorkJob(job?.name))) continue;
    const res = id ? reserved.get(id) : undefined;
    const hold = heldAgent(run, labelsByAgent, res);
    const holdMine = mine || (want !== "" && (res?.repo ?? "").toLowerCase() === want);
    if (hold) addHold(hold, holdMine);
  }
  // A reservation whose run was not in this list (the queue read was partial) still counts.
  for (const [id, res] of reserved) {
    if (seen.has(id) || (skip && id === skip)) continue;
    addHold(res.agent, want !== "" && res.repo.toLowerCase() === want);
  }
  return { queued, repoActive };
}

const RESERVE_MAX_AGE_MS = 6 * 60 * 60 * 1000;

/**
 * Reservations still worth counting. Drop one once its run has an agent job, once the run is gone
 * from a complete active-run list (it finished), or once it is older than six hours (the agent
 * job's own cap is three). An incomplete list keeps reservations it didn't see.
 * @param saved `{ [runId]: { agent, repo, at } }`
 * @returns the same shape
 */
export function reconcileReservations(saved, runs, labelsByAgent, { complete = true, now = Date.now(), maxAgeMs = RESERVE_MAX_AGE_MS } = {}) {
  const byId = new Map((runs ?? []).filter((r) => r?.id != null).map((r) => [String(r.id), r]));
  const keep = {};
  for (const [id, res] of Object.entries(saved ?? {})) {
    if (!res || typeof res !== "object" || !validName(res.agent)) continue;
    const at = Date.parse(res.at);
    if (Number.isFinite(at) && now - at > maxAgeMs) continue;
    const run = byId.get(String(id));
    if (run) {
      if (runClaimsAgent(run, labelsByAgent)) continue;
    } else if (complete) continue;
    keep[id] = { agent: res.agent, repo: String(res.repo ?? ""), at: typeof res.at === "string" ? res.at : "" };
  }
  return keep;
}

/**
 * The agent named by the choose job's log (`choose-agent: <agent>: ...`), last one wins.
 * A downloaded job log starts with a BOM, and each line starts with a timestamp such as
 * `2026-12-31T22:35:55.1427048Z `. A bare line (the process's own stdout) matches too.
 */
export function choiceFromLog(text) {
  let found = "";
  for (const line of String(text ?? "").split(/\r?\n/)) {
    const m = line.match(/^(?:\uFEFF)?(?:\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\s+)?choose-agent: ([a-z0-9][a-z0-9-]{0,31}): /);
    if (m && validName(m[1])) found = m[1];
  }
  return found;
}

/**
 * Usage budget left per agent from a governor pace document. Higher means more left.
 * `gap` is how far usage is past the week's target (positive = over), so budget left is `-gap`.
 * An agent with no numeric gap is omitted: its budget is unknown, not zero.
 */
export function budgetFromPace(pace) {
  const out = {};
  const ais = pace?.ais;
  if (!ais || typeof ais !== "object") return out;
  for (const [ai, p] of Object.entries(ais)) {
    if (typeof p?.gap === "number" && Number.isFinite(p.gap)) out[ai] = -p.gap;
  }
  return out;
}

/**
 * The agent a fix round must stay with, from the PR's origin marker.
 * Returns `{ agent, model }`, `{ unknown: true }` when a trusted marker doesn't name an agent
 * this queue can resolve, `{ untrusted: true }` when the only marker is from another login,
 * or null when there is no marker. `login` is one login or a list, as in parseMarkers.
 */
export function originAuthor(comments, login, userDir) {
  const trusted = parseMarkers(comments, login).origin;
  if (trusted) {
    const model = trusted.model && trusted.model !== "default" && MODEL_RE.test(trusted.model) ? trusted.model : "";
    const named = validName(trusted.agent);
    if (named) return { agent: named, model: model && model !== named ? model : "" };
    if (!model) return { agent: DEFAULT_AGENT, model: "" };
    try {
      const r = resolveAgent({ model, userDir });
      return { agent: r.def.name, model: r.model || "" };
    } catch {
      return { unknown: true };
    }
  }
  const everyone = [...new Set((comments ?? []).map((c) => c.author?.login ?? c.user?.login ?? "").filter(Boolean))];
  if (everyone.length && parseMarkers(comments, everyone).origin) return { untrusted: true };
  return null;
}

/**
 * Pick an agent.
 * @param {object} o
 * @param {string[]|string} o.agents preference order (AIQ_AUTO_AGENTS)
 * @param {Record<string, {online: number, busy: number}>} [o.runners] online includes busy
 * @param {Record<string, number>} [o.queued] jobs waiting (not running) per agent
 * @param {Record<string, number>} [o.budget] usage budget left; omit an agent whose budget is unknown
 * @param {Record<string, number>} [o.repoActive] this repo's queued or running jobs per agent
 * @param {number|null} [o.repoMax] AIQ_REPO_MAX_ACTIVE; anything else means no limit
 * @param {string} [o.fallback] used when the choice can't be made (default claude)
 * @param {string} [o.error] set when the choice can't be made (the runner list couldn't be read)
 * @param {string} [o.stay] agent a fix round must keep
 * @returns {{ agent: string, why: string, warning: string }} why is one line
 */
export function chooseAgent({
  agents = [], runners = {}, queued = {}, budget = {}, repoActive = {}, repoMax = null, fallback = DEFAULT_AGENT, error = "", stay = "",
} = {}) {
  const fb = validName(fallback) || DEFAULT_AGENT;
  const kept = validName(stay);
  if (kept) return { agent: kept, why: `${kept}: fix round stays with the agent that opened the PR`, warning: "" };
  const fail = (reason) => ({ agent: fb, why: `${fb}: ${reason}`, warning: reason });
  if (error) return fail(oneLine(error) || "the choice could not be made");

  const list = agentList(agents);
  if (!list.length) return fail("no agents are set up for auto");
  const slot = (a) => {
    const r = runners?.[a];
    return {
      online: typeof r?.online === "number" && Number.isFinite(r.online) ? Math.max(0, r.online) : 0,
      busy: typeof r?.busy === "number" && Number.isFinite(r.busy) ? Math.max(0, r.busy) : 0,
    };
  };
  const eligible = list.filter((a) => slot(a).online >= 1);
  if (!eligible.length) return fail("no auto agent has a runner online");

  const max = Number.isInteger(repoMax) && repoMax > 0 ? repoMax : null;
  let pool = eligible;
  let limited = false;
  if (max) {
    const under = eligible.filter((a) => numOr0(repoActive?.[a]) < max);
    if (under.length) {
      pool = under;
      limited = true;
    }
  }
  const q = (a) => numOr0(queued?.[a]);
  const room = (a) => slot(a).online - slot(a).busy - q(a);
  const open = pool.filter((a) => room(a) > 0);
  const skipped = max && limited ? eligible.filter((a) => !pool.includes(a)) : [];
  const note = !max ? ""
    : !limited ? ` (at this repo's limit of ${max}; no other agent to use)`
      : skipped.length ? ` (${skipped.join(", ")} at this repo's limit of ${max})`
        : "";

  if (open.length) {
    const known = open.filter((a) => typeof budget?.[a] === "number" && Number.isFinite(budget[a]));
    if (open.length > 1 && known.length) {
      const best = Math.max(...known.map((a) => budget[a]));
      const pick = known.find((a) => budget[a] === best);
      const others = known.filter((a) => a !== pick).map((a) => `${a} ${fmt(budget[a])}`);
      const detail = others.length ? ` (${fmt(budget[pick])}; ${others.join(", ")})` : "";
      return { agent: pick, why: `${pick}: idle runner, most budget left${detail}${note}`, warning: "" };
    }
    const pick = open[0];
    const why = open.length > 1 ? `${pick}: idle runner, first in the list` : `${pick}: idle runner`;
    return { agent: pick, why: why + note, warning: "" };
  }
  const minQ = Math.min(...pool.map(q));
  const pick = pool.find((a) => q(a) === minQ);
  const others = pool.filter((a) => a !== pick).map((a) => `${a} ${q(a)}`);
  const detail = others.length ? ` (${q(pick)}; ${others.join(", ")})` : "";
  return { agent: pick, why: `${pick}: shortest queue${detail}${note}`, warning: "" };
}

/** Concatenated JSON values, as `gh api --paginate -q` prints them (one object, or many, pretty or not). */
export function parseJsonValues(text) {
  const out = [];
  const s = String(text ?? "");
  let i = 0;
  while (i < s.length) {
    while (i < s.length && /\s/.test(s[i])) i++;
    if (i >= s.length) break;
    if (s[i] !== "{" && s[i] !== "[") {
      const end = s.indexOf("\n", i);
      const slice = (end === -1 ? s.slice(i) : s.slice(i, end)).trim();
      if (slice) {
        try {
          out.push(JSON.parse(slice));
        } catch {
          out.push(slice);
        }
      }
      i = end === -1 ? s.length : end + 1;
      continue;
    }
    const start = i;
    let depth = 0;
    let inStr = false;
    let esc = false;
    for (; i < s.length; i++) {
      const c = s[i];
      if (inStr) {
        if (esc) esc = false;
        else if (c === "\\") esc = true;
        else if (c === "\"") inStr = false;
        continue;
      }
      if (c === "\"") {
        inStr = true;
        continue;
      }
      if (c === "{" || c === "[") depth++;
      else if (c === "}" || c === "]") {
        depth--;
        if (depth === 0) {
          i++;
          try {
            out.push(JSON.parse(s.slice(start, i)));
          } catch {
            /* skip a broken value and keep going */
          }
          break;
        }
      }
    }
    if (depth !== 0) break;
  }
  return out;
}
