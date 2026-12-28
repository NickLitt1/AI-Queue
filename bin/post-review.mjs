#!/usr/bin/env node
// The review job's two steps outside the agent (agent-job.yml with review_sha).
//
//   post-review.mjs --check --repo owner/name --pr N --sha SHA
//       before the agent: the PR is open, its branch is in the same repo (a fork's code never runs on
//       the runner host), and SHA is still its head. Exit 1 when not.
//   post-review.mjs --repo owner/name --pr N --sha SHA --round R --exit CODE --result result.json [--run-url URL]
//       after it: posts the verdict and review as one PR comment (lib/pr-review.mjs). Without a usable
//       verdict it posts nothing and exits 1; the watcher then tries again later.
//   post-review.mjs --stopped STATUS --job-id ID --repo owner/name --pr N [--run-url URL]
//       after a review's fix round that ended without a commit on purpose: tells the watcher to leave it.
//
// With an App, the reviewer's own token is read-only, so only this script posts.
import fs from "node:fs";
import { readVerdict, reviewComment, stoppedComment } from "../lib/pr-review.mjs";
import { ghFailure, runGh } from "../lib/gh-run.mjs";

function arg(name) {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] ?? "" : "";
}
function die(msg) {
  console.log(`::error title=Review::${String(msg).replace(/\r?\n/g, " ")}`);
  process.exit(1);
}
function gh(args) {
  const r = runGh(["gh"], args);
  if (r.status !== 0) die(ghFailure(r, `gh ${args.slice(0, 2).join(" ")}`));
  return r.stdout;
}
const [repo, pr, sha, round] = ["--repo", "--pr", "--sha", "--round"].map(arg);
if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) die("--repo must be owner/name");
if (!/^\d+$/.test(pr)) die("a review needs a PR number");
const post = (body) => gh(["api", "-X", "POST", `repos/${repo}/issues/${pr}/comments`, "-f", `body=${body}`, "--silent"]);

if (process.argv.includes("--stopped")) {
  const body = stoppedComment({ jobId: arg("--job-id"), status: arg("--stopped"), runUrl: arg("--run-url") });
  if (!body) die("--job-id isn't one of a review's fix rounds");
  post(body);
  process.exit(0);
}
if (!/^[0-9a-f]{40}$/.test(sha)) die("the commit to review must be a full SHA");

if (process.argv.includes("--check")) {
  const p = JSON.parse(gh(["api", `repos/${repo}/pulls/${pr}`]));
  if (p.state !== "open") die(`${repo}#${pr} is ${p.state}`);
  if (p.head?.repo?.full_name?.toLowerCase() !== repo.toLowerCase()) die(`${repo}#${pr} comes from a fork; reviews only run on branches of the repo itself`);
  if (p.head.sha !== sha) die(`${repo}#${pr} moved on from ${sha.slice(0, 8)}; the watcher reviews the new commit`);
  console.log(`post-review: ${repo}#${pr} is open at ${sha.slice(0, 8)}`);
  process.exit(0);
}

if (!/^[1-9]\d{0,2}$/.test(round)) die("--round must be a number");
if (arg("--exit") !== "0") die(`the reviewer ended with exit ${arg("--exit") || "?"}; no verdict`);
let text = "";
try {
  const ev = JSON.parse(fs.readFileSync(arg("--result"), "utf8"));
  // Plain-text agents (docs/agents.md) keep only their last lines, so a review would lose findings.
  if (ev.format === "text") die("this agent's output is `text`, which can't carry a whole review; use claude or grok to review");
  text = ev.result;
} catch {
  /* reported below */
}
const v = readVerdict(text);
if (!v) die("the review didn't end with `RESULT: PASS review=CLEAR` or `review=CHANGES`; nothing posted");
post(reviewComment({ ...v, sha, round, runUrl: arg("--run-url") }));
console.log(`post-review: ${repo}#${pr} round ${round}: ${v.verdict}`);
// For review.yml's verdict job, which records it as the reviewer App.
if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `review=${v.verdict.toLowerCase()}\n`);
