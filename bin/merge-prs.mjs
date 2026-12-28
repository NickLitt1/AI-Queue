#!/usr/bin/env node
// Auto-merge: squash-merges PRs that the reviewer App approved at their exact head commit, when CI is
// green and the branch is up to date (lib/pr-merge.mjs). Runs in watch.yml after the review loop.
//
//   merge-prs.mjs --repos "o/a" --reviewer "my-reviewer[bot]" [--mode live] [--writers "my-app[bot]"]
//                 [--hold-paths "infra/,Dockerfile"] [--dry-run]
//
// --mode: `live` merges; `off` does nothing; anything else (default) only logs what it would do.
// --writers: the logins agents post as. The reviewer can't be one of them.
//
// One step per repo and run: a merge moves the default branch, so every other PR has to be looked at
// again. An approved PR that is behind gets the default branch merged in; CI and the review then run on
// the new commit. Uses the host gh login (or GH_TOKEN).
import { approval, basicHold, decideMerge, mergeMode, reviewerProblem } from "../lib/pr-merge.mjs";
import { ghFailure, runGh } from "../lib/gh-run.mjs";

const arg = (name) => {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] ?? "" : "";
};
const list = (name) => arg(name).split(",").map((s) => s.trim()).filter(Boolean);
const repos = list("--repos");
const reviewer = arg("--reviewer").trim();
const holdPaths = list("--hold-paths");
const mode = mergeMode(arg("--mode"));
const live = mode === "live" && !process.argv.includes("--dry-run");
/** An updated PR gets this long for its CI and review before another one is updated. */
const UPDATE_TURN_MS = 2 * 3_600_000;

function fail(msg) {
  console.log(`::error title=Auto-merge::${String(msg).replace(/\r?\n/g, " ")}`);
  process.exit(1);
}
if (mode === "off" || !repos.length) {
  console.log("merge-prs: off");
  process.exit(0);
}
for (const r of repos) if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(r)) fail(`bad repo '${r}'`);
const problem = reviewerProblem(reviewer, list("--writers"));
if (problem) fail(problem);

function gh(args) {
  const r = runGh(["gh"], args);
  if (r.status !== 0) throw new Error(ghFailure(r, `gh ${args.slice(0, 2).join(" ")}`));
  return r.stdout;
}
const get = (path) => JSON.parse(gh(["api", path]));
/** Every page of a list, one JSON object per line. */
const all = (path, jq = ".[]") => gh(["api", `${path}${path.includes("?") ? "&" : "?"}per_page=100`, "--paginate", "--jq", `${jq} | tojson`])
  .split("\n").filter(Boolean).map((l) => JSON.parse(l));

const reviewsOf = (repo, n) => all(`repos/${repo}/pulls/${n}/reviews`);
/** Reads what decideMerge() needs. The reviews and the PR itself come last: a new objection, label or commit then still counts. */
function read(repo, pr) {
  const sha = pr.head.sha;
  const files = all(`repos/${repo}/pulls/${pr.number}/files`);
  const checkRuns = all(`repos/${repo}/commits/${sha}/check-runs`, ".check_runs[]");
  const statuses = all(`repos/${repo}/commits/${sha}/status`, ".statuses[]");
  const behindBy = get(`repos/${repo}/compare/${encodeURIComponent(pr.base.ref)}...${sha}`).behind_by;
  const reviews = reviewsOf(repo, pr.number);
  return { files, checkRuns, statuses, behindBy, reviews, pr: get(`repos/${repo}/pulls/${pr.number}`) };
}

let errors = 0;
function warn(where, e) {
  errors++;
  console.log(`::warning title=Auto-merge::${where}: ${String(e.message).replace(/\r?\n/g, " ")}`);
}
/** One PR that can't be read or merged must not hold up the others; the run still ends red. */
function onePr(repo, pr, fn) {
  try {
    fn();
  } catch (e) {
    warn(`${repo}#${pr.number}`, e);
  }
}
for (const repo of repos) {
  const say = (pr, text) => console.log(`merge-prs: ${repo}#${pr.number}: ${text}`);
  try {
    const candidates = [];
    let updating = null;
    for (const pr of all(`repos/${repo}/pulls?state=open&sort=created&direction=asc`)) {
      const hold = basicHold(pr, { reviewer });
      if (hold) { say(pr, `skip (${hold})`); continue; }
      onePr(repo, pr, () => {
        const a = approval(reviewsOf(repo, pr.number), pr.head.sha, { reviewer });
        if (a.approved) return candidates.push(pr);
        say(pr, `skip (${a.reason})`);
        // Updated a moment ago: its CI and review are under way, so let it go first.
        if (a.stale && !updating && Date.now() - Date.parse(get(`repos/${repo}/commits/${pr.head.sha}`).commit.committer.date) < UPDATE_TURN_MS) updating = pr;
      });
    }
    let behind = null;
    let merged = false;
    for (const listed of candidates) {
      onePr(repo, listed, () => {
        const facts = read(repo, listed);
        const { pr } = facts;
        const a = approval(facts.reviews, listed.head.sha, { reviewer });
        let hold = basicHold(pr, { reviewer });
        if (!a.approved) hold = a.reason;
        if (pr.head.sha !== listed.head.sha) hold = "it just got a new commit";
        const d = hold ? { action: "wait", reason: hold } : decideMerge({ ...facts, holdPaths });
        if (d.action === "wait") return say(pr, `wait (${d.reason})`);
        if (d.action === "update") {
          behind ??= pr;
          return say(pr, d.reason);
        }
        say(pr, `${live ? "merging" : "would merge"} ${pr.head.sha.slice(0, 8)} (${d.reason})`);
        if (live) gh(["api", "-X", "PUT", `repos/${repo}/pulls/${pr.number}/merge`, "-f", "merge_method=squash", "-f", `sha=${pr.head.sha}`, "--silent"]);
        merged = true;
      });
      if (merged) break;
    }
    if (merged || !behind) continue;
    if (updating) { say(behind, `wait (#${updating.number} was just updated and goes first)`); continue; }
    say(behind, `${live ? "updating" : "would update"} its branch; CI and the review run again`);
    if (live) gh(["api", "-X", "PUT", `repos/${repo}/pulls/${behind.number}/update-branch`, "-f", `expected_head_sha=${behind.head.sha}`, "--silent"]);
  } catch (e) {
    warn(repo, e);
  }
}
if (errors) process.exit(1);
