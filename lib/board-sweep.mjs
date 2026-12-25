// Which board items to move to Done. The job sets In review / Needs human / Blocked / Failed when it ends,
// but what clears those happens later and outside any job, so the watch sweep looks for it:
//   - the issue or PR is closed or merged;
//   - (issue) a PR of its own merged after the item got its value: one GitHub links as closing it,
//     one whose title ends "(#N)", or one whose body says "fixes/closes/resolves #N". Repos that
//     keep issues open until a deploy (an awaiting-promote label, say) still see Done here;
//   - (Needs human, Blocked, Failed) the value is older than staleDays: the agent's part is long over and
//     the issue itself still says what's open. 0 turns this off.
// Items with no Agent value aren't AI-Queue's and are left alone, as are ones already Done.
//
// Time gated: work nobody can move before a date (end of a season, a pilot's week). The date is
// the board's "Gated until" Date field, the first day (in `tz`) the gate is open:
//   - an open item with a future Gated until moves to Time gated from any column but Running
//     (a job is mid-run). Done is included: a finish that wrote Done over a still-shut gate is
//     put back (issue #38). The job's final board step does the same immediately;
//   - a Time gated item never expires, and on its day goes back to Ready (the date has come;
//     nothing needs a person just because of it); one with no date stays where a person put it.

export const DONE = "Done";
export const TIME_GATED = "Time gated";
export const NEEDS_HUMAN = "Needs human";
export const READY = "Ready";
export const BLOCKED = "Blocked";
export const AFTER_JOB = new Set(["In review", "Needs human", "Blocked", "Failed"]);
export const EXPIRES = new Set(["Needs human", "Blocked", "Failed"]);
export const DEFAULT_STALE_DAYS = 3;
export const DEFAULT_GATE_FIELD = "Gated until";

/** True when `gate` is a YYYY-MM-DD still after `today` (also YYYY-MM-DD). The gate opens on its day. */
export function gateStillShut(gate, today) {
  const day = /^\d{4}-\d{2}-\d{2}$/;
  return typeof gate === "string" && day.test(gate) && typeof today === "string" && day.test(today) && gate > today;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** Does this PR say it is the work for issue #n? */
export function prOwnsIssue(pr, n) {
  if (!pr || !n) return false;
  const num = String(n);
  if (new RegExp(`\\(#${num}\\)\\s*$`).test(pr.title ?? "")) return true;
  return new RegExp(`\\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\\s*:?\\s+#${num}\\b`, "i").test(pr.body ?? "");
}

/** Merged PRs (from a cross-reference or a closing link) that are this issue's own work. */
export function ownMergedPrs(content) {
  const repo = content?.repository?.nameWithOwner;
  const n = content?.number;
  const out = [];
  for (const pr of content?.closedByPullRequestsReferences?.nodes ?? []) {
    if (pr?.merged && pr.mergedAt) out.push(pr);
  }
  for (const ev of content?.timelineItems?.nodes ?? []) {
    const pr = ev?.source;
    if (!pr?.merged || !pr.mergedAt) continue;
    if (repo && pr.repository?.nameWithOwner && pr.repository.nameWithOwner !== repo) continue;
    if (prOwnsIssue(pr, n)) out.push(pr);
  }
  return out;
}

/** Today's date ("YYYY-MM-DD") in time zone `tz` (an IANA name; a bad one is UTC). */
export function dayIn(nowMs, tz = "UTC") {
  const fmt = (zone) =>
    new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" }).format(
      new Date(nowMs),
    );
  try {
    return fmt(tz || "UTC");
  } catch {
    return fmt("UTC");
  }
}

/** The item's Gated until as "YYYY-MM-DD", or null (no value, or not a date). */
export function gateOf(item) {
  const d = item?.gate?.date;
  return typeof d === "string" && /^\d{4}-\d{2}-\d{2}$/.test(d) ? d : null;
}

/**
 * @returns {{value: string, why: string} | null} the value to set and why, or null to leave the item.
 */
export function sweepDecision(item, { now = Date.now(), staleDays = DEFAULT_STALE_DAYS, tz = "UTC" } = {}) {
  const fv = item?.fieldValueByName;
  const agent = fv?.name;
  const content = item?.content;
  const state = content?.state;
  if (!agent || !state) return null;
  // Closed and already Done: nothing to write. An open Done item can still be put back
  // in Time gated below, when its gate has not opened yet.
  if ((state === "CLOSED" || state === "MERGED") && agent === DONE) return null;
  if (state === "CLOSED" || state === "MERGED") return { value: DONE, why: state.toLowerCase() };

  const gate = gateOf(item);
  const gated = gateStillShut(gate, dayIn(now, tz));
  if (agent === TIME_GATED) {
    return gate !== null && !gated ? { value: READY, why: `gate passed (Gated until ${gate})` } : null;
  }
  // Running stays for the length of the job. Every other open column, including Done,
  // goes back while the date is still ahead.
  if (gated && agent !== "Running") return { value: TIME_GATED, why: `gated until ${gate}` };
  if (agent === DONE || !AFTER_JOB.has(agent)) return null;

  const since = Date.parse(fv.updatedAt ?? "");
  if (Number.isFinite(since)) {
    const pr = ownMergedPrs(content).find((p) => Date.parse(p.mergedAt) > since);
    if (pr) return { value: DONE, why: `PR #${pr.number} merged` };
  }
  const days = Number(staleDays);
  if (EXPIRES.has(agent) && days > 0 && Number.isFinite(since) && now - since > days * DAY_MS) {
    return { value: DONE, why: `${agent} for over ${days}d with no change` };
  }
  return null;
}

/** Back-compat: just the value. */
export function sweepValue(item, opts) {
  return sweepDecision(item, opts)?.value ?? null;
}

/** Board numbers to sweep: the default board plus every per-repo board, once each. */
export function boardsToSweep(defaultNumber, projectsJson) {
  let map = {};
  try {
    map = JSON.parse(projectsJson || "{}") ?? {};
  } catch {
    map = {};
  }
  const all = [defaultNumber, ...Object.values(map)].map((n) => String(n ?? "").trim()).filter((n) => /^\d+$/.test(n));
  return [...new Set(all)];
}
