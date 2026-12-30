// Auto-merge: which PRs may be merged (lib/pr-merge.mjs), and that the scripts do only that.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { approval, basicHold, checksHold, decideMerge, filesHold, mergeMode, PIPELINE_FILES, reviewerProblem } from "../lib/pr-merge.mjs";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (f) => fs.readFileSync(path.join(root, f), "utf8");
const A = "a".repeat(40);
const B = "b".repeat(40);
const reviewer = "rev[bot]";
const repo = { full_name: "o/r", default_branch: "main" };
const pr = (over = {}) => ({
  number: 5, state: "open", draft: false, user: { login: "app[bot]" }, labels: [], changed_files: 1, mergeable: true,
  head: { sha: A, repo }, base: { ref: "main", repo }, ...over,
});
const review = (state, commit_id = A, login = reviewer, submitted_at = "2026-01-01T00:00:00Z") => ({ state, commit_id, user: { login }, submitted_at });
const ok = { name: "test", status: "completed", conclusion: "success" };
const ready = (over = {}) => ({ pr: pr(), files: [{ filename: "lib/x.mjs" }], checkRuns: [ok], statuses: [], behindBy: 0, ...over });

test("only the word live merges", () => {
  assert.deepEqual(["live", " LIVE ", "off", "", undefined, "true", "Live!"].map(mergeMode), ["live", "live", "off", "dry-run", "dry-run", "dry-run", "dry-run"]);
});

test("the reviewer must be an App that agents don't post as", () => {
  assert.equal(reviewerProblem(reviewer, ["app[bot]"]), null);
  for (const r of ["", undefined, "rev", "rev[bot] x"]) assert.match(reviewerProblem(r), /must be a GitHub App/);
  for (const w of ["rev[bot]", "Rev[bot]", "app/rev", "rev"]) assert.match(reviewerProblem(reviewer, ["me", w]), /approve its own work/);
});

test("basicHold: forks, drafts, other bases, hold labels and the reviewer's own PRs are left alone", () => {
  assert.equal(basicHold(pr(), { reviewer }), null);
  for (const [over, why] of [
    [{ state: "closed" }, /not open/],
    [{ draft: true }, /draft/],
    [{ draft: undefined }, /draft/],
    [{ head: { sha: A, repo: { full_name: "x/r" } } }, /fork/],
    [{ head: { sha: A, repo: null } }, /fork/],
    [{ base: { ref: "dev", repo } }, /default branch/],
    [{ head: { sha: "abc", repo } }, /head commit/],
    [{ user: { login: "Rev[bot]" } }, /opened by the reviewer/],
    [{ labels: undefined }, /labels/],
    ...["hold", "HOLD", "hold-for-me", "hold: later", "do-not-merge", "ai-queue-off"].map((name) => [{ labels: [{ name }] }, /label/]),
  ]) assert.match(String(basicHold(pr(over), { reviewer })), why, JSON.stringify(over));
  assert.equal(basicHold(pr({ labels: [{ name: "household" }] }), { reviewer }), null);
});

test("approval: only the reviewer App's last word on the exact head commit counts", () => {
  const yes = (...r) => approval(r, A, { reviewer }).approved;
  const late = "2026-01-02T00:00:00Z";
  assert.equal(yes(review("APPROVED")), true);
  assert.equal(yes(), false);
  assert.equal(yes(review("APPROVED", A, "app[bot]")), false, "the agents' App");
  assert.equal(yes(review("APPROVED", A, "rev")), false, "a person with the App's name");
  assert.equal(yes(review("COMMENTED")), false);
  assert.equal(yes(review("APPROVED"), review("COMMENTED", A, reviewer, late)), true);
  // GitHub's order isn't relied on.
  assert.equal(yes(review("CHANGES_REQUESTED", A, reviewer, late), review("APPROVED")), false);
  assert.equal(yes(review("APPROVED", A, reviewer, late), review("CHANGES_REQUESTED")), true);
  assert.equal(yes(review("DISMISSED")), false);
  assert.equal(yes(review("APPROVED"), review("CHANGES_REQUESTED", B, "human")), false);
  assert.equal(yes(review("APPROVED"), review("CHANGES_REQUESTED", B, "human"), review("APPROVED", A, "human", late)), true);
  assert.deepEqual([approval([review("APPROVED", B)], A, { reviewer })].map((x) => [x.approved, x.stale]), [[false, true]]);
});

test("checksHold: every check green, and at least one really passed", () => {
  const run = (conclusion, status = "completed") => ({ name: "c", status, conclusion });
  assert.equal(checksHold([ok, run("skipped"), run("neutral")], [{ context: "s", state: "success" }]), null);
  assert.equal(checksHold([], [{ context: "s", state: "success" }]), null);
  for (const c of ["failure", "cancelled", "timed_out", "action_required", "stale", null]) assert.match(checksHold([ok, run(c)], []), /failed/);
  assert.match(checksHold([ok, run(null, "queued")], []), /still running/);
  assert.match(checksHold([ok], [{ context: "s", state: "pending" }]), /still running/);
  assert.match(checksHold([ok], [{ context: "s", state: "error" }]), /failed/);
  assert.match(checksHold([], []), /no check/);
  assert.match(checksHold([run("skipped")], []), /no check/);
  assert.match(checksHold(undefined, []), /can't be read/);
});

test("filesHold: workflows, the merge code, chosen paths and incomplete lists wait for a human", () => {
  const f = (...names) => names.map((filename) => ({ filename }));
  assert.equal(filesHold(f("lib/x.mjs", "docs/github/a.md"), 2), null);
  for (const p of [".github/workflows/a.yml", ".github/ai-queue/finish.sh", "template/control-repo/.github/workflows/watch.yml", ...PIPELINE_FILES]) assert.match(filesHold(f("a", p), 2), /a human merges/, p);
  assert.match(filesHold([{ filename: "a.yml", previous_filename: ".github/workflows/a.yml" }], 1), /a human merges/);
  assert.match(filesHold(f("infra/x/y"), 1, ["infra/"]), /infra/);
  assert.match(filesHold(f("Dockerfile"), 1, ["Dockerfile"]), /Dockerfile/);
  assert.equal(filesHold(f("Dockerfile.md", "infrastructure/a"), 2, ["Dockerfile", "infra/"]), null);
  assert.match(filesHold(f("a"), 2), /incomplete/);
  assert.match(filesHold([], 0), /incomplete/);
});

test("PIPELINE_FILES has every file that the deciding scripts load", () => {
  const seen = new Set();
  const visit = (f) => {
    if (seen.has(f)) return;
    seen.add(f);
    for (const m of read(f).matchAll(/from "(\.[^"]+)"/g)) visit(path.posix.join(path.posix.dirname(f), m[1]));
  };
  for (const f of ["bin/merge-prs.mjs", "bin/post-review.mjs", "bin/submit-review.mjs", "bin/watch-prs.mjs", "bin/new-reviewer-app.mjs"]) visit(f);
  assert.deepEqual([...seen].filter((f) => !PIPELINE_FILES.includes(f)), []);
});

test("decideMerge: merge when all is well, update when behind, else wait", () => {
  assert.equal(decideMerge(ready()).action, "merge");
  assert.equal(decideMerge(ready({ behindBy: 2 })).action, "update");
  for (const over of [
    { behindBy: undefined }, { checkRuns: [] }, { files: [] }, { files: [{ filename: ".github/x" }] },
    { files: [{ filename: "infra/a" }], holdPaths: ["infra/"] },
    { pr: pr({ mergeable: false }) }, { pr: pr({ mergeable: null }) }, { pr: pr({ mergeable: undefined }) },
  ]) assert.equal(decideMerge(ready(over)).action, "wait", JSON.stringify(over));
  // One that a human merges anyway isn't updated: that would cost a review.
  assert.equal(decideMerge(ready({ behindBy: 2, files: [{ filename: ".github/x" }] })).action, "wait");
});

/** Runs a script with a fake gh. prs: [{pr, reviews, files, runs, behind, date, now}]; now: the PR as re-read. */
function run(script, args, { prs = [], fail = "", env = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aiq-merge-"));
  const log = path.join(dir, "calls");
  fs.writeFileSync(path.join(dir, "prs"), JSON.stringify(prs));
  fs.writeFileSync(path.join(dir, "gh"), `#!/usr/bin/env node
const fs=require("fs"),a=process.argv.slice(2);fs.appendFileSync(${JSON.stringify(log)},JSON.stringify(a)+"\\n");
const u=a.find((x)=>x.startsWith("repos/")),P=JSON.parse(fs.readFileSync(${JSON.stringify(path.join(dir, "prs"))},"utf8")),fail=${JSON.stringify(fail)};
if(fail&&u.includes(fail)){console.error("HTTP 500");process.exit(1)}
if(a.includes("-X"))process.exit(0);
const lines=(l)=>{for(const x of l)console.log(JSON.stringify(x))};
const by=(k)=>P.find((p)=>u.includes(k(p)));
if(/\\/pulls\\?/.test(u))lines(P.map((p)=>p.pr));
else if(/\\/reviews/.test(u)){const p=by((p)=>"/pulls/"+p.pr.number+"/"),n=fs.readFileSync(${JSON.stringify(log)},"utf8").split("/pulls/"+p.pr.number+"/reviews").length-1;lines(n>1&&p.later||p.reviews)}
else if(/\\/files/.test(u))lines(by((p)=>"/pulls/"+p.pr.number+"/").files||[{filename:"lib/x.mjs"}]);
else if(/check-runs/.test(u))lines(by((p)=>p.pr.head.sha).runs||[${JSON.stringify(ok)}]);
else if(/\\/status/.test(u))lines([]);
else if(/\\/compare\\//.test(u))console.log(JSON.stringify({behind_by:by((p)=>p.pr.head.sha).behind||0}));
else if(/\\/commits\\//.test(u))console.log(JSON.stringify({commit:{committer:{date:by((p)=>p.pr.head.sha).date}}}));
else if(/\\/pulls\\/\\d+$/.test(u)){const p=P.find((p)=>u.endsWith("/"+p.pr.number));console.log(JSON.stringify(p.now||p.pr))}
else{console.error("unexpected "+u);process.exit(1)}
`, { mode: 0o755 });
  const e = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(AIQ_|GITHUB_|GH_)/.test(k)));
  const r = spawnSync("node", [path.join(root, script), ...args], { encoding: "utf8", env: { ...e, PATH: `${dir}:${process.env.PATH}`, ...env } });
  const calls = fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [];
  return { r, calls, writes: calls.filter((c) => c.includes("-X")) };
}
const merge = (prs, args = ["--mode", "live"], opts = {}) => run("bin/merge-prs.mjs", ["--repos", "o/r", "--reviewer", reviewer, "--writers", "app[bot]", ...args], { prs, ...opts });
const nth = (number, over = {}) => pr({ number, head: { sha: String(number).repeat(40), repo }, ...over });
const cleared = (number, over = {}) => ({ pr: nth(number), reviews: [review("APPROVED", String(number).repeat(40))], ...over });

test("merge-prs squash-merges the oldest ready PR, pinned to its commit, one per run", () => {
  const m = merge([{ pr: nth(1), reviews: [] }, cleared(2), cleared(3)]);
  assert.equal(m.r.status, 0, m.r.stdout + m.r.stderr);
  assert.deepEqual(m.writes, [["api", "-X", "PUT", "repos/o/r/pulls/2/merge", "-f", "merge_method=squash", "-f", `sha=${"2".repeat(40)}`, "--silent"]]);
});

test("merge-prs writes nothing unless the mode is live and it isn't a dry run", () => {
  for (const args of [[], ["--mode", ""], ["--mode", "yes"], ["--mode", "live", "--dry-run"]]) {
    const m = merge([cleared(2)], args);
    assert.equal(m.writes.length, 0, args.join(" "));
    assert.match(m.r.stdout, /#2: would merge 22222222/);
    assert.equal(merge([cleared(2, { behind: 1 })], args).writes.length, 0);
  }
  assert.equal(merge([cleared(2)], ["--mode", "off"]).calls.length, 0);
});

test("merge-prs refuses a reviewer that agents post as", () => {
  const m = run("bin/merge-prs.mjs", ["--repos", "o/r", "--mode", "live", "--reviewer", "app[bot]", "--writers", "app[bot]"], { prs: [cleared(2)] });
  assert.equal(m.r.status, 1);
  assert.equal(m.calls.length, 0);
});

test("merge-prs looks at the PR again right before merging", () => {
  for (const now of [nth(2, { labels: [{ name: "hold" }] }), nth(2, { head: { sha: B, repo } }), nth(2, { state: "closed" })]) {
    assert.equal(merge([cleared(2, { now })]).writes.length, 0);
  }
});

test("merge-prs sees an objection that came in while it was checking", () => {
  const sha = "2".repeat(40);
  const m = merge([cleared(2, { later: [review("APPROVED", sha), review("CHANGES_REQUESTED", sha, "human")] })]);
  assert.equal(m.writes.length, 0);
  assert.match(m.r.stdout, /#2: wait \(human asked for changes\)/);
});

test("merge-prs: one PR that can't be read or merged doesn't hold up the others, but the run fails", () => {
  for (const fail of ["/pulls/2/reviews", "/pulls/2/files", "/pulls/2/merge"]) {
    const m = merge([cleared(2), cleared(3)], undefined, { fail });
    assert.match(m.writes.at(-1)[3], /pulls\/3\/merge$/, fail);
    assert.equal(m.r.status, 1, fail);
  }
});

test("merge-prs updates one approved PR that is behind, and gives it time before the next", () => {
  const m = merge([cleared(2, { behind: 1 }), cleared(3, { behind: 1 })]);
  assert.deepEqual(m.writes, [["api", "-X", "PUT", "repos/o/r/pulls/2/update-branch", "-f", `expected_head_sha=${"2".repeat(40)}`, "--silent"]]);
  const updated = (ms) => ({ pr: nth(1), reviews: [review("APPROVED", B)], date: new Date(Date.now() - ms).toISOString() });
  assert.equal(merge([updated(60_000), cleared(2, { behind: 1 })]).writes.length, 0);
  assert.equal(merge([updated(3 * 3_600_000), cleared(2, { behind: 1 })]).writes.length, 1);
  // One that is ready doesn't wait for either.
  assert.match(merge([updated(60_000), cleared(2, { behind: 1 }), cleared(3)]).writes[0][3], /pulls\/3\/merge$/);
});

test("merge-prs merges nothing it couldn't check, and says so", () => {
  for (const fail of ["/reviews", "/files", "check-runs", "/status", "/compare/", "/pulls/2"]) {
    const m = merge([cleared(2)], undefined, { fail });
    assert.equal(m.writes.length, 0, fail);
    assert.equal(m.r.status, 1, fail);
  }
});

test("submit-review approves or asks for changes on the exact commit", () => {
  const submit = (verdict, sha = A, env = { GH_TOKEN: "t" }) => run("bin/submit-review.mjs", ["--repo", "o/r", "--pr", "5", "--sha", sha, "--verdict", verdict], { env });
  for (const [verdict, event] of [["clear", "APPROVE"], ["changes", "REQUEST_CHANGES"]]) {
    const c = submit(verdict).writes[0];
    assert.equal(c[3], "repos/o/r/pulls/5/reviews");
    assert.ok(c.includes(`event=${event}`) && c.includes(`commit_id=${A}`));
  }
  for (const m of [submit(""), submit("CLEAR"), submit("clear", "abc"), submit("clear", A, {})]) {
    assert.equal(m.r.status, 1);
    assert.equal(m.calls.length, 0);
  }
});

test("the workflows keep the reviewer's key away from the runner host, and are off by default", () => {
  const review = read("template/control-repo/.github/workflows/review.yml");
  const verdict = review.slice(review.indexOf("\n  verdict:"));
  assert.match(verdict, /needs: review\n/);
  assert.match(verdict, /vars\.AIQ_REVIEWER_LOGIN != '' && needs\.review\.outputs\.review != ''/);
  assert.match(verdict, /runs-on: \$\{\{ fromJSON\(vars\.AIQ_VERDICT_RUNNER_LABELS \|\| '"ubuntu-latest"'\) \}\}\n/, "GitHub's machine unless someone chooses otherwise");
  assert.match(verdict, /environment: ai-queue-reviewer\n/);
  assert.match(verdict, /create-github-app-token@v2[\s\S]*permission-pull-requests: write/);
  const others = [review.slice(0, review.indexOf("\n  verdict:")), ...["agent.yml", "watch.yml", "agent-test.yml"].map((f) => read(`template/control-repo/.github/workflows/${f}`)), read(".github/workflows/agent-job.yml"), read(".github/workflows/watch.yml")];
  for (const t of others) assert.ok(!t.includes("REVIEWER_APP"));
  assert.match(read(".github/workflows/watch.yml"), /if: \$\{\{ !cancelled\(\) && inputs\.merge_repos != '' \}\}/);
  assert.match(read(".github/workflows/agent-job.yml"), /name: Post the review\n {8}id: post_review\n/);
  assert.match(read(".github/workflows/agent-job.yml"), /review: \$\{\{ steps\.post_review\.outputs\.review \}\}/);
});
