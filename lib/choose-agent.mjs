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
 * Runner labels for an agent, the same rules as the control repo's agent.yml: Claude uses
 * `claude` (JSON, default `["claude-agent"]`), Grok uses `grok`, anything else `["<agent>-agent"]`.
 * A value that isn't a JSON list of label names is ignored.
 */
export function runnerLabelsFor(agent, { claude = "", grok = "" } = {}) {
  const parse = (raw, dflt) => {
    if (raw == null || String(raw).trim() === "") return dflt;
    try {
      const v = JSON.parse(raw);
      if (Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === "string" && /^[A-Za-z0-9._-]+$/.test(x))) return v;
    } catch {
      /* a bad variable falls back to the default labels rather than failing the job */
    }
    return dflt;
  };
  if (agent === "grok") return parse(grok, ["grok-agent"]);
  if (!agent || agent === "claude" || agent === "auto") return parse(claude, ["claude-agent"]);
  if (!validName(agent)) return parse(claude, ["claude-agent"]);
  return [`${agent}-agent`];
}

function labelNames(labels) {
  const out = [];
  for (const l of labels ?? []) {
    const name = typeof l === "string" ? l : l?.name;
    if (typeof name === "string" && name) out.push(name);
  }
  return out;
}

/** The first agent in `labelsByAgent` (preference order) whose labels are all on `labels`. */
export function agentForLabels(labels, labelsByAgent) {
  const have = new Set(labelNames(labels));
  for (const [agent, need] of Object.entries(labelsByAgent ?? {})) {
    if (need?.length && need.every((l) => have.has(l))) return agent;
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
      if (!need?.length || !need.every((l) => have.includes(l))) continue;
      out[agent].online++;
      if (r.busy) out[agent].busy++;
    }
  }
  return out;
}

/** `owner/name` out of an agent.yml run title (`agent owner/name #12`, `fix-round owner/name PR #4`). */
export function repoFromTitle(title) {
  const m = String(title ?? "").match(/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+/);
  return m ? m[0] : "";
}

const WAITING = new Set(["queued", "waiting", "pending", "requested"]);

/**
 * Queued jobs per agent, and queued-or-running jobs for one target repo per agent.
 * `runs` is `{ id, title, jobs: [{ status, labels }] }`. `skipRunId` is the choosing run itself.
 * An in-progress job is busy on a runner, so it is not also counted as queued.
 */
export function countAgentJobs(runs, labelsByAgent, repo, skipRunId = "") {
  const queued = {};
  const repoActive = {};
  for (const agent of Object.keys(labelsByAgent ?? {})) {
    queued[agent] = 0;
    repoActive[agent] = 0;
  }
  const want = String(repo ?? "").toLowerCase();
  for (const run of runs ?? []) {
    if (skipRunId !== "" && skipRunId != null && String(run?.id) === String(skipRunId)) continue;
    const mine = want !== "" && repoFromTitle(run?.title).toLowerCase() === want;
    for (const job of run?.jobs ?? []) {
      const agent = agentForLabels(job?.labels, labelsByAgent);
      if (!agent) continue;
      const status = String(job?.status ?? "").toLowerCase();
      const waiting = WAITING.has(status);
      if (waiting) queued[agent]++;
      if (mine && (waiting || status === "in_progress")) repoActive[agent]++;
    }
  }
  return { queued, repoActive };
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
