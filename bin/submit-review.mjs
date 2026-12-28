#!/usr/bin/env node
// Records a review round's verdict as a GitHub review by the reviewer App: an approval or a request for
// changes on the exact commit. Auto-merge (bin/merge-prs.mjs) trusts only this. Runs in review.yml's
// `verdict` job, away from the machine that runs agents, with GH_TOKEN = the reviewer App's token.
//
//   submit-review.mjs --repo owner/name --pr N --sha SHA --verdict clear|changes [--run-url URL]
import { ghFailure, runGh } from "../lib/gh-run.mjs";

const arg = (name) => {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] ?? "" : "";
};
function die(msg) {
  console.log(`::error title=Verdict::${String(msg).replace(/\r?\n/g, " ")}`);
  process.exit(1);
}
const [repo, pr, sha, verdict, runUrl] = ["--repo", "--pr", "--sha", "--verdict", "--run-url"].map(arg);
if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) die("--repo must be owner/name");
if (!/^\d+$/.test(pr)) die("--pr must be a number");
if (!/^[0-9a-f]{40}$/.test(sha)) die("--sha must be a full SHA");
const event = { clear: "APPROVE", changes: "REQUEST_CHANGES" }[verdict];
if (!event) die("--verdict must be clear or changes");
if (!process.env.GH_TOKEN) die("no token for the reviewer App");

const body = `AI-Queue review: ${verdict === "clear" ? "clear" : "changes needed"} at \`${sha.slice(0, 8)}\`.${runUrl ? ` [Run](${runUrl})` : ""} The findings are in the review comment on this PR.`;
const r = runGh(["gh"], ["api", "-X", "POST", `repos/${repo}/pulls/${pr}/reviews`, "-f", `commit_id=${sha}`, "-f", `event=${event}`, "-f", `body=${body}`, "--silent"]);
if (r.status !== 0) die(ghFailure(r, "gh api reviews"));
console.log(`submit-review: ${repo}#${pr} ${event} at ${sha.slice(0, 8)}`);
