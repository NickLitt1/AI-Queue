// Auto-merge (docs/architecture.md, "Auto-merge"): which cleared PR may be merged. Pure functions;
// bin/merge-prs.mjs does the GitHub calls.
//
// The proof that a review was clear is a GitHub approval by the reviewer App on the PR's exact head
// commit. The review loop's own comments don't count: agents can post as the App that writes them.
// Anything missing or unreadable means no merge.

export const HOLD_LABEL = /^(hold([-:].*)?|do-not-merge|ai-queue-off)$/i;

/**
 * Files that decide what gets merged, or handle an App's key. A PR that touches one waits for a human, like one that touches
 * a .github folder. (They exist only in AI-Queue itself; in other repos this list matches nothing.)
 */
export const PIPELINE_FILES = [
  "bin/merge-prs.mjs", "bin/new-reviewer-app.mjs", "bin/post-review.mjs", "bin/submit-review.mjs", "bin/watch-prs.mjs",
  "bin/broker-grant.mjs", "bin/token-broker.mjs", "lib/token-broker.mjs", "runner/git-credential-app.mjs",
  "lib/agents.mjs", "lib/dispatch.mjs", "lib/gh-run.mjs", "lib/pr-merge.mjs", "lib/pr-review.mjs", "lib/pr-watch.mjs",
];

const lower = (s) => String(s ?? "").trim().toLowerCase();
/** Exact, unlike sameLogin(): `x` is a person and `x[bot]` an App, and only one of them may approve. */
const isLogin = (user, login) => lower(user?.login) !== "" && lower(user?.login) === lower(login);

/** Unknown words mean dry-run, so a typo never merges. */
export function mergeMode(raw) {
  const v = lower(raw);
  return v === "live" || v === "off" ? v : "dry-run";
}

/** Why this reviewer can't be trusted to approve merges, or null. `writers`: logins agents post as. */
export function reviewerProblem(reviewer, writers = []) {
  if (!/^[a-z0-9-]+\[bot\]$/i.test(reviewer ?? "")) return "the reviewer must be a GitHub App's login, such as my-reviewer[bot]";
  if (writers.some((w) => lower(w).replace(/^app\//, "").replace(/\[bot\]$/, "") === lower(reviewer).replace(/\[bot\]$/, ""))) {
    return `${reviewer} is also a login that agents post as, so it could approve its own work`;
  }
  return null;
}

/** The first reason to leave a PR alone that its list entry already shows, or null. */
export function basicHold(pr, { reviewer }) {
  if (pr?.state !== "open") return "not open";
  if (pr.draft !== false) return "draft";
  if (!pr.head?.repo?.full_name || lower(pr.head.repo.full_name) !== lower(pr.base?.repo?.full_name)) return "from a fork";
  if (!pr.base.ref || pr.base.ref !== pr.base.repo.default_branch) return `its base is ${pr.base.ref}, not the default branch`;
  if (!/^[0-9a-f]{40}$/.test(pr.head.sha ?? "")) return "no head commit";
  if (isLogin(pr.user, reviewer)) return "opened by the reviewer";
  if (!Array.isArray(pr.labels)) return "its labels can't be read";
  const label = pr.labels.map((l) => String(l?.name ?? l)).find((l) => HOLD_LABEL.test(l.trim()));
  return label ? `label ${label}` : null;
}

/**
 * What the reviews say about the head commit.
 * @returns {{approved: boolean, stale: boolean, reason: string}} stale: the reviewer's last word is an
 *   approval of an earlier commit
 */
export function approval(reviews, headSha, { reviewer }) {
  const last = new Map(); // login -> last review that takes a position
  const at = (r) => Date.parse(r.submitted_at ?? "") || 0;
  for (const r of [...(reviews ?? [])].sort((a, b) => at(a) - at(b))) {
    if (["APPROVED", "CHANGES_REQUESTED", "DISMISSED"].includes(r.state)) last.set(lower(r.user?.login), r);
  }
  const mine = last.get(lower(reviewer));
  const no = (reason, stale = false) => ({ approved: false, stale, reason });
  if (!mine) return no(`no approval by ${reviewer}`);
  if (mine.state !== "APPROVED") return no(`${reviewer} ${mine.state === "DISMISSED" ? "had its approval dismissed" : "asked for changes"}`);
  if (mine.commit_id !== headSha) return no(`${reviewer} approved ${String(mine.commit_id).slice(0, 8)}, not the current commit`, true);
  const against = [...last.values()].find((r) => r.state === "CHANGES_REQUESTED");
  if (against) return no(`${against.user?.login} asked for changes`);
  return { approved: true, stale: false, reason: `approved by ${reviewer}` };
}

/** Why CI isn't green, or null. At least one check has to have really passed. */
export function checksHold(checkRuns, statuses) {
  if (!Array.isArray(checkRuns) || !Array.isArray(statuses)) return "its checks can't be read";
  const pending = [
    ...checkRuns.filter((c) => c.status !== "completed").map((c) => c.name),
    ...statuses.filter((s) => s.state === "pending").map((s) => s.context),
  ];
  const failed = [
    ...checkRuns.filter((c) => c.status === "completed" && !["success", "neutral", "skipped"].includes(c.conclusion)).map((c) => c.name),
    ...statuses.filter((s) => !["success", "pending"].includes(s.state)).map((s) => s.context),
  ];
  if (failed.length) return `failed: ${failed.join(", ")}`;
  if (pending.length) return `still running: ${pending.join(", ")}`;
  if (![...checkRuns.map((c) => c.conclusion), ...statuses.map((s) => s.state)].includes("success")) return "no check has passed";
  return null;
}

/** Why its files need a human, or null. `extra`: more paths; one that ends in / is a folder. */
export function filesHold(files, changedFiles, extra = []) {
  // GitHub lists at most 3000 files: anything we can't see could be a protected one.
  if (!Array.isArray(files) || !files.length || files.length !== changedFiles) return "its file list is incomplete";
  const held = files.flatMap((f) => [f.filename, f.previous_filename].filter(Boolean))
    .find((p) => /(^|\/)\.github\//i.test(p) || PIPELINE_FILES.includes(p) || extra.some((e) => (e.endsWith("/") ? p.startsWith(e) : p === e)));
  return held ? `changes ${held}, which a human merges` : null;
}

/**
 * The step for a PR that passed basicHold() and approval().
 * @returns {{action: "merge"|"update"|"wait", reason: string}}
 */
export function decideMerge({ pr, files, checkRuns, statuses, behindBy, holdPaths = [] }) {
  const wait = (reason) => ({ action: "wait", reason });
  const hold = filesHold(files, pr.changed_files, holdPaths) ?? checksHold(checkRuns, statuses);
  if (hold) return wait(hold);
  if (pr.mergeable !== true) return wait(pr.mergeable === false ? "merge conflicts" : "GitHub is still working out whether it can be merged");
  if (!Number.isInteger(behindBy)) return wait("can't tell whether it is up to date");
  // CI and the review saw the PR without what was merged since, so they have to run again.
  if (behindBy > 0) return { action: "update", reason: `approved, but ${behindBy} commit(s) behind ${pr.base.ref}` };
  return { action: "merge", reason: "approved, CI green, up to date" };
}
