// Issue pickup (docs/architecture.md, "Issue pickup"): which labelled issue may start a job, and why each
// other one waits. Pure functions; bin/pickup.mjs reads GitHub.
//
// The label is a person's go-ahead, so what counts is who added it, not that it is there. A queue that
// approves its own findings never runs out of work: each fix is checked, the check files the next issue.

import { closedIssues } from "./close-keywords.mjs";
import { evaluateGate, markerLines, parseStartsAfter } from "./starts-after.mjs";
import { NAME_RE } from "./agents.mjs";
import { HOLD_LABEL } from "./pr-merge.mjs";

const SLUG = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const lower = (s) => String(s ?? "").trim().toLowerCase();

/** Per repo, all optional. docs/architecture.md, "Issue pickup", describes them. */
const DEFAULTS = Object.freeze({ label: "ai:ready", labelers: [], hold: ["blocked"], priority: [], skill: "", max: 1 });

const text = (v) => typeof v === "string" && v.trim() !== "" && !/[,\r\n]/.test(v);
const CHECKS = {
  label: [text, "must be one label"],
  labelers: [(v) => Array.isArray(v) && v.every(text), "must be a list of logins"],
  hold: [(v) => Array.isArray(v) && v.every(text), "must be a list of labels"],
  priority: [(v) => Array.isArray(v) && v.every(text), "must be a list of labels, most urgent first"],
  skill: [(v) => v === "" || NAME_RE.test(v), "must be a skill name"],
  max: [(v) => Number.isInteger(v) && v >= 1 && v <= 20, "must be a whole number from 1 to 20"],
};

/**
 * The repos to read and their settings, from `{"owner/repo": {...}}`. A repo with a setting that isn't
 * understood is left out and reported: a misspelled `hold` must not turn into no hold.
 * @returns {{repos: {repo: string, cfg: object}[], problems: string[]}}
 */
export function parsePickup(raw) {
  let all;
  try {
    all = JSON.parse(raw || "{}");
  } catch (e) {
    return { repos: [], problems: [`not valid JSON: ${e.message}`] };
  }
  const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
  if (!isObject(all)) return { repos: [], problems: ['must be an object of "owner/repo": settings'] };
  const repos = [];
  const problems = [];
  for (const [repo, set] of Object.entries(all)) {
    const bad = !SLUG.test(repo) ? ["not an owner/repo name"]
      : !isObject(set) ? ["settings must be an object"]
        : Object.entries(set).flatMap(([k, v]) =>
          !Object.hasOwn(CHECKS, k) ? [`unknown setting '${k}'`] : CHECKS[k][0](v) ? [] : [`'${k}' ${CHECKS[k][1]}`]);
    if (bad.length) problems.push(`${repo}: ${bad.join("; ")}`);
    else repos.push({ repo, cfg: { ...DEFAULTS, ...set } });
  }
  return { repos, problems };
}

const names = (issue) => (issue.labels ?? []).map((l) => lower(l.name ?? l));
/** The labels that keep an issue waiting. AI-Queue's own hold labels always count. */
const holds = (issue, cfg) => names(issue).filter((l) => HOLD_LABEL.test(l) || cfg.hold.some((h) => lower(h) === l));

/** Most urgent first: the first `priority` label an issue has, then the oldest issue. */
export function inOrder(issues, cfg) {
  const rank = (it) => {
    const i = cfg.priority.findIndex((p) => names(it).includes(lower(p)));
    return i < 0 ? cfg.priority.length : i;
  };
  return [...issues].sort((a, b) => rank(a) - rank(b) || a.number - b.number);
}

/**
 * When the label that is on the issue now was added, and by whom. Null when its history doesn't say.
 * @param timeline the issue's events from GitHub's timeline API, oldest first
 */
export function approval(timeline, label) {
  const last = timeline.filter((e) => (e.event === "labeled" || e.event === "unlabeled") && lower(e.label?.name) === lower(label)).at(-1);
  return last?.event === "labeled" && last.actor?.login
    ? { at: last.created_at, by: last.actor.login, person: last.actor.type === "User" }
    : null;
}

/** PRs of the same repo that say they close this issue, read from the PRs that mention it. */
function closingPrs(timeline, repo, n) {
  return timeline
    .filter((e) => e.event === "cross-referenced" && e.source?.issue?.pull_request)
    .map((e) => e.source.issue)
    .filter((pr) => lower(pr.repository?.full_name) === lower(repo) && closedIssues(pr.body, repo).includes(n));
}

/**
 * Who may approve an issue, lift a hold or make an issue wait: people who can manage the repo's issues, and
 * the bots in `labelers`.
 * @param manages (login) => whether GitHub says that person has triage access or more
 */
const trusts = (cfg, login, manages) => cfg.labelers.some((l) => lower(l) === lower(login)) || manages(login);

/**
 * The issue's "Starts after" lines: its own, and those in comments by bots and by people it trusts. Not in
 * an outsider's comment, who could stall any issue. Only a trusted author's line may lift `hold`.
 */
export function startsAfter({ issue, timeline, cfg, manages }) {
  const from = (login, text, source) => ({ source, text, mayRelease: trusts(cfg, login, manages) });
  const comments = timeline
    .filter((e) => e.event === "commented" && e.user?.login && markerLines(e.body).length)
    .map((e) => ({ ...from(e.user.login, e.body, "comment"), bot: e.user.type === "Bot" }))
    .filter((c) => c.mayRelease || c.bot);
  const own = markerLines(issue.body).length ? [from(issue.user?.login ?? "", issue.body, "body")] : [];
  return parseStartsAfter([...own, ...comments], { self: issue.number });
}

/** Whether an unfinished run of the control repo works on this issue, from the run's title. */
export const hasRun = (titles, repo, n) =>
  titles.some((t) => new RegExp(` ${repo.replace(/[.]/g, "\\.")} #${n}(?!\\d)`, "i").test(t));
/** Unfinished jobs of a repo. Reviews don't count: they start by themselves and change nothing. */
export const jobsOf = (titles, repo) => titles.filter((t) => !/^review \S+ PR #\d+ round /i.test(t) && lower(t).includes(` ${lower(repo)} `)).length;

/**
 * The job's id: the same for the same approval, so two pickups can't start it twice. Taking the label
 * off and adding it again is a new approval, and a new id.
 */
export const pickupJobId = (n, at) => `aiq-issue-${n}-${Math.floor(Date.parse(at) / 1000).toString(36)}`;

/** What the issue's labels alone say: why it waits, or null. Saves reading the history of the others. */
export function waitsByLabel(issue, cfg) {
  const on = holds(issue, cfg);
  // "Starts after: … releases: hold" can lift `hold`, and only the history says whether it does.
  return on.length && !on.every((l) => l === "hold") ? `label ${on.join(", ")}` : null;
}

/**
 * @param issue    {number, body, labels, user}
 * @param timeline its timeline events
 * @param titles   titles of the control repo's unfinished runs
 * @param manages  (login) => whether that person can manage the repo's issues
 * @param lookup   (n) => the state of #n, for "Starts after" (lib/starts-after.mjs)
 * @returns {{start: string, by: string} | {wait: string}} the job id to start with, or why not
 */
export function decidePickup({ repo, cfg, issue, timeline, titles, manages, lookup, now = new Date() }) {
  const n = issue.number;
  const byLabel = waitsByLabel(issue, cfg);
  if (byLabel) return { wait: byLabel };
  const ok = approval(timeline, cfg.label);
  if (!ok) return { wait: `can't tell who added ${cfg.label}` };
  if (!trusts(cfg, ok.by, (login) => ok.person && manages(login)))
    return { wait: `${cfg.label} was added by ${ok.by}, ${ok.person ? "who can't manage issues here" : "not by a person"}` };
  if (hasRun(titles, repo, n)) return { wait: "a job is running" };
  const prs = closingPrs(timeline, repo, n);
  const open = prs.find((pr) => pr.state === "open");
  if (open) return { wait: `PR #${open.number} is open for it` };
  // Merged before the label was added: whoever added it knew, and wants more done.
  const merged = prs.find((pr) => Date.parse(pr.pull_request.merged_at ?? "") > Date.parse(ok.at));
  if (merged) return { wait: `fixed by PR #${merged.number}` };
  const gate = evaluateGate(startsAfter({ issue, timeline, cfg, manages }), { lookup, now });
  if (gate.status === "waiting" || gate.status === "problem") return { wait: `starts after ${gate.text}` };
  if (holds(issue, cfg).length && !(gate.status === "met" && gate.releases.includes("hold"))) return { wait: "label hold" };
  return { start: pickupJobId(n, ok.at), by: ok.by };
}

