// Which board items to move to Done. The job sets In review / Needs human / Failed when it ends,
// but what clears those happens later and outside any job, so the watch sweep looks for it:
//   - the issue or PR is closed or merged;
//   - (issue) a PR of its own merged after the item got its value: one GitHub links as closing it,
//     one whose title ends "(#N)", or one whose body says "fixes/closes/resolves #N". Repos that
//     keep issues open until a deploy (an awaiting-promote label, say) still see Done here;
//   - (Needs human, Failed) the value is older than staleDays: the agent's part is long over and
//     the issue itself still says what's open. 0 turns this off.
// Items with no Agent value aren't AI-Queue's and are left alone, as are ones already Done.

export const DONE = "Done";
export const AFTER_JOB = new Set(["In review", "Needs human", "Failed"]);
export const EXPIRES = new Set(["Needs human", "Failed"]);
export const DEFAULT_STALE_DAYS = 3;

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

/**
 * @returns {{value: string, why: string} | null} the value to set and why, or null to leave the item.
 */
export function sweepDecision(item, { now = Date.now(), staleDays = DEFAULT_STALE_DAYS } = {}) {
  const fv = item?.fieldValueByName;
  const agent = fv?.name;
  const content = item?.content;
  const state = content?.state;
  if (!agent || agent === DONE || !state) return null;
  if (state === "CLOSED" || state === "MERGED") return { value: DONE, why: state.toLowerCase() };
  if (!AFTER_JOB.has(agent)) return null;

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
