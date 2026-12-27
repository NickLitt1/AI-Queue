// Pure logic for the CI-wake watcher: read a PR's checks and AI-Queue's marker comments, and decide
// whether to start a fix round. bin/watch-prs.mjs does the I/O; bin/track-pr.mjs writes the origin
// marker when a run opens a PR.
//
// Markers are HTML comments in PR comments posted by the watcher's own login or another one it trusts
// (the GitHub App agents run as); everyone else's are ignored. lib/pr-review.mjs has the review ones:
//   <!-- aiq:origin issue=12 model=sonnet -->      the run that opened the PR (agent=<name> too when it named one)
//   <!-- aiq:fix sha=<head sha> round=2 kind=ci --> a fix round was dispatched for that head commit
//   <!-- aiq:gave-up sha=<head sha> -->           the watcher stopped; a human takes it from here

import { decideReview, reviewFixLines } from "./pr-review.mjs";

const FAILED_CONCLUSIONS = new Set(["FAILURE", "TIMED_OUT", "STARTUP_FAILURE", "ACTION_REQUIRED"]);
const FAILED_STATES = new Set(["FAILURE", "ERROR"]);

/**
 * CI state of a PR head from `gh pr view --json statusCheckRollup`.
 * CANCELLED / SKIPPED / NEUTRAL / STALE checks count as neither pass nor fail: a cancelled run is
 * usually a superseded one.
 * @returns {{state: "none"|"pending"|"failed"|"passed", failed: {name: string, url: string}[]}}
 */
export function ciState(rollup) {
  const checks = Array.isArray(rollup) ? rollup : [];
  if (!checks.length) return { state: "none", failed: [] };
  const failed = [];
  let pending = false;
  for (const c of checks) {
    if (c.__typename === "StatusContext" || (c.context && !c.name)) {
      if (c.state === "PENDING" || c.state === "EXPECTED") pending = true;
      else if (FAILED_STATES.has(c.state)) failed.push({ name: c.context, url: c.targetUrl ?? "" });
    } else {
      if (c.status && c.status !== "COMPLETED") pending = true;
      else if (FAILED_CONCLUSIONS.has(c.conclusion)) failed.push({ name: c.name ?? c.workflowName ?? "check", url: c.detailsUrl ?? "" });
    }
  }
  // Wait for the whole run: a fix started while other checks still run would miss their failures.
  if (pending) return { state: "pending", failed };
  return { state: failed.length ? "failed" : "passed", failed };
}

export const RESTART = "/ai-queue restart";
const MARKER_RE = /<!--\s*aiq:(origin|fix|gave-up|reviewed|review|stopped)(?=\s)([^>]*)-->/g;

/**
 * Whether two GitHub logins name the same account (case-insensitive). A GitHub App bot shows up as
 * "name[bot]" in REST and AIQ_LOGIN, but as "name" (comment authors) or "app/name" (PR authors) in
 * gh's GraphQL output, so those forms match each other. Empty never matches.
 */
export function sameLogin(a, b) {
  const norm = (x) => String(x ?? "").trim().toLowerCase().replace(/^app\//, "").replace(/\[bot\]$/, "");
  const x = norm(a);
  return x !== "" && x === norm(b);
}

/** Marker records from PR comments written by `login`, or by any of them when it is a list (see sameLogin). */
export function parseMarkers(comments, login) {
  const out = { origin: null, fixes: [], gaveUp: [], reviews: [], reviewed: [], stopped: [] };
  const logins = [login].flat().filter(Boolean);
  for (const c of comments ?? []) {
    const author = c.author?.login ?? c.user?.login ?? "";
    if (!logins.some((l) => sameLogin(author, l))) continue;
    // "/ai-queue restart" forgets every round so far, also after giving up.
    if (String(c.body ?? "").trim() === RESTART) Object.assign(out, { fixes: [], gaveUp: [], reviews: [], reviewed: [], stopped: [] });
    for (const m of String(c.body ?? "").matchAll(MARKER_RE)) {
      const attrs = Object.fromEntries([...m[2].matchAll(/([a-z]+)=([A-Za-z0-9._:/-]+)/g)].map((x) => [x[1], x[2]]));
      if (m[1] === "origin" && !out.origin) out.origin = attrs;
      else if (m[1] === "fix") out.fixes.push({ ...attrs, at: c.createdAt });
      else if (m[1] === "gave-up") out.gaveUp.push(attrs);
      else if (m[1] === "review") out.reviews.push({ ...attrs, at: c.createdAt });
      else if (m[1] === "stopped") out.stopped.push(attrs);
      else if (m[1] === "reviewed") out.reviewed.push({ ...attrs, url: c.url });
    }
  }
  return out;
}

/**
 * What to do with one open ai-queue PR.
 * @param pr {headRefOid, mergeable, statusCheckRollup, comments, isDraft}
 * @param opts review: decideReview()'s options; turns the review loop on for this PR. fixCi: false = the PR isn't
 *   labelled for CI and conflict fix rounds.
 * @returns {{action: "fix"|"review"|"give-up"|"skip", kind?: "ci"|"conflict"|"review", round?: number, reason: string, failed?: object[]}}
 */
export function decide(pr, { login, maxRounds = 3, fixCi = true, review = null } = {}) {
  const sha = pr.headRefOid;
  const markers = parseMarkers(pr.comments, login);
  if (markers.gaveUp.length) return { action: "skip", reason: "already handed to a human" };
  const fixes = markers.fixes.filter((f) => f.kind !== "review");
  const green = pr.mergeable !== "CONFLICTING" && ciState(pr.statusCheckRollup).state === "passed"
    // Checks that were all cancelled or skipped didn't pass anything.
    && pr.statusCheckRollup.some((c) => (c.conclusion ?? c.state) === "SUCCESS");
  if (green && review) return pr.isDraft ? { action: "skip", reason: "draft" } : decideReview(pr, markers, review);
  if (!fixCi) return { action: "skip", reason: green ? "CI green" : "waiting for green CI and no conflicts" };
  if (fixes.some((f) => f.sha === sha)) return { action: "skip", reason: `a fix round was already started for ${sha.slice(0, 8)}` };

  let kind = null;
  let failed = [];
  if (pr.mergeable === "CONFLICTING") kind = "conflict";
  else {
    const ci = ciState(pr.statusCheckRollup);
    if (ci.state === "pending") return { action: "skip", reason: "CI still running" };
    if (ci.state !== "failed") return { action: "skip", reason: ci.state === "passed" ? "CI green" : "no checks" };
    kind = "ci";
    failed = ci.failed;
  }
  const round = fixes.length + 1;
  if (round > maxRounds) {
    return { action: "give-up", kind, round, failed, reason: `${fixes.length} fix round(s) done, still ${kind === "ci" ? "failing CI" : "conflicting"}` };
  }
  return { action: "fix", kind, round, failed, reason: kind === "ci" ? `${failed.length} failed check(s)` : "merge conflict" };
}

/** The prompt for a fix round. Check names and URLs come from the repo's own CI. */
export function fixPrompt({ repo, pr, kind, round, failed, review }) {
  const head = `Fix round ${round} for PR #${pr.number} (${pr.url}) in ${repo}, branch \`${pr.headRefName}\`.`;
  const common = [
    `You start detached at the branch head: \`git switch ${pr.headRefName}\` first, then commit and push to that branch. Don't open a new PR and don't force-push.`,
    "Before you finish, run every check this repo's CI runs that you can run locally, and say which ones you couldn't run.",
    "End with `RESULT: PARKED <PR link>` when you pushed a fix. If the failure isn't caused by this PR (a flaky test, CI infrastructure, a failure that is also on the base branch), don't change code to hide it: end with `RESULT: BLOCKED <reason> needs-human=decision`.",
  ];
  if (kind === "review") return [head, ...reviewFixLines({ sha: pr.headRefOid, review }), ...common].join("\n\n");
  if (kind === "conflict") {
    return [
      head,
      `The PR has merge conflicts with its base branch \`${pr.baseRefName}\`. Merge \`origin/${pr.baseRefName}\` into the branch (a merge, not a rebase), resolve the conflicts keeping both sides' intent, and push.`,
      ...common,
    ].join("\n\n");
  }
  const list = failed.map((f) => `- ${f.name}${f.url ? ` (${f.url})` : ""}`).join("\n");
  return [
    head,
    `CI failed on head ${pr.headRefOid}:\n${list}`,
    "Read the failing logs first (`gh pr checks`, `gh run view <run-id> --log-failed`), find the cause, and fix it on the branch.",
    ...common,
  ].join("\n\n");
}

/** First PR URL in the target repo found in a run's final text. */
export function findPrUrl(text, repo) {
  if (typeof text !== "string" || !repo) return null;
  const esc = repo.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const m = text.match(new RegExp(`https://github\\.com/${esc}/pull/(\\d+)`, "i"));
  return m ? { url: m[0], number: Number(m[1]) } : null;
}
