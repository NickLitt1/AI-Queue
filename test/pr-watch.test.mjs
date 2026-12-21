import { test } from "node:test";
import assert from "node:assert/strict";
import { ciState, decide, findPrUrl, fixPrompt, parseMarkers, sameLogin } from "../lib/pr-watch.mjs";

const run = (name, conclusion, status = "COMPLETED") => ({ __typename: "CheckRun", name, status, conclusion, detailsUrl: `https://x/${name}` });
const ctx = (context, state) => ({ __typename: "StatusContext", context, state, targetUrl: `https://x/${context}` });
const me = "agent-login";
const comment = (body, login = me) => ({ author: { login }, body });
const pr = (over = {}) => ({
  number: 7, url: "https://github.com/o/r/pull/7", headRefName: "fix-7", baseRefName: "main",
  headRefOid: "abc123def456", mergeable: "MERGEABLE", statusCheckRollup: [run("test", "SUCCESS")], comments: [], ...over,
});

test("ciState: pending wins until everything finishes; cancelled/skipped are ignored", () => {
  assert.equal(ciState([]).state, "none");
  assert.equal(ciState([run("a", "SUCCESS"), run("b", "SKIPPED"), run("c", "CANCELLED")]).state, "passed");
  assert.equal(ciState([run("a", "FAILURE"), run("b", null, "IN_PROGRESS")]).state, "pending");
  const f = ciState([run("a", "FAILURE"), run("b", "TIMED_OUT"), ctx("ext", "ERROR"), ctx("ok", "SUCCESS")]);
  assert.equal(f.state, "failed");
  assert.deepEqual(f.failed.map((x) => x.name), ["a", "b", "ext"]);
  assert.equal(ciState([ctx("ext", "PENDING")]).state, "pending");
});

test("parseMarkers only trusts the watcher's own login", () => {
  const m = parseMarkers([
    comment("hi <!-- aiq:origin issue=12 model=opus -->"),
    comment("<!-- aiq:fix sha=aaa round=1 kind=ci -->"),
    comment("<!-- aiq:gave-up sha=zzz -->", "someone-else"),
    comment("<!-- aiq:fix sha=bbb round=9 kind=ci -->", "someone-else"),
  ], "AGENT-LOGIN");
  assert.deepEqual(m.origin, { issue: "12", model: "opus" });
  assert.deepEqual(m.fixes.map((f) => f.sha), ["aaa"]);
  assert.equal(m.gaveUp.length, 0);
});

test("decide: green, pending and no-check PRs are skipped", () => {
  assert.equal(decide(pr(), { login: me }).action, "skip");
  assert.equal(decide(pr({ statusCheckRollup: [run("t", null, "QUEUED")] }), { login: me }).reason, "CI still running");
  assert.equal(decide(pr({ statusCheckRollup: [] }), { login: me }).reason, "no checks");
});

test("decide: a failure starts round 1, once per head commit", () => {
  const p = pr({ statusCheckRollup: [run("lint", "FAILURE")] });
  const d = decide(p, { login: me });
  assert.equal(d.action, "fix");
  assert.equal(d.kind, "ci");
  assert.equal(d.round, 1);
  const again = decide({ ...p, comments: [comment(`<!-- aiq:fix sha=${p.headRefOid} round=1 kind=ci -->`)] }, { login: me });
  assert.equal(again.action, "skip");
  // A fake marker from someone else doesn't suppress it.
  assert.equal(decide({ ...p, comments: [comment(`<!-- aiq:fix sha=${p.headRefOid} round=1 -->`, "x")] }, { login: me }).action, "fix");
});

test("decide: a new failing commit after a round is round 2; past max rounds it gives up once", () => {
  const fails = { statusCheckRollup: [run("lint", "FAILURE")] };
  const r2 = decide(pr({ ...fails, comments: [comment("<!-- aiq:fix sha=old1 round=1 kind=ci -->")] }), { login: me, maxRounds: 2 });
  assert.equal(r2.round, 2);
  const over = decide(pr({ ...fails, comments: [comment("<!-- aiq:fix sha=o1 round=1 -->"), comment("<!-- aiq:fix sha=o2 round=2 -->")] }), { login: me, maxRounds: 2 });
  assert.equal(over.action, "give-up");
  const after = decide(pr({ ...fails, comments: [comment("<!-- aiq:gave-up sha=x -->")] }), { login: me });
  assert.equal(after.action, "skip");
});

test("decide: merge conflicts start a conflict round even with green CI", () => {
  const d = decide(pr({ mergeable: "CONFLICTING" }), { login: me });
  assert.equal(d.action, "fix");
  assert.equal(d.kind, "conflict");
});

test("fixPrompt names the branch, the failures and the RESULT contract", () => {
  const p = pr();
  const ci = fixPrompt({ repo: "o/r", pr: p, kind: "ci", round: 2, failed: [{ name: "lint", url: "https://x/lint" }] });
  assert.match(ci, /Fix round 2 for PR #7/);
  assert.match(ci, /git switch fix-7/);
  assert.match(ci, /- lint \(https:\/\/x\/lint\)/);
  assert.match(ci, /RESULT: PARKED/);
  assert.match(ci, /needs-human=decision/);
  const cf = fixPrompt({ repo: "o/r", pr: p, kind: "conflict", round: 1, failed: [] });
  assert.match(cf, /Merge `origin\/main` into the branch/);
});

test("findPrUrl only matches the target repo", () => {
  assert.deepEqual(findPrUrl("RESULT: PARKED https://github.com/o/r/pull/12", "o/r"), { url: "https://github.com/o/r/pull/12", number: 12 });
  assert.equal(findPrUrl("see https://github.com/o/other/pull/3", "o/r"), null);
  assert.equal(findPrUrl("https://github.com/o/r.x/pull/3", "o/r"), null);
});

test("sameLogin: an App bot's REST, GraphQL and PR-author forms are one login; others differ", () => {
  assert.ok(sameLogin("college-picks-bot[bot]", "college-picks-bot"));
  assert.ok(sameLogin("College-Picks-Bot", "app/college-picks-bot"));
  assert.ok(sameLogin("me", "ME"));
  assert.ok(!sameLogin("college-picks-bot[bot]", "college-picks"));
  assert.ok(!sameLogin("", ""));
  assert.ok(!sameLogin(undefined, "me"));
  const m = parseMarkers([{ author: { login: "college-picks-bot" }, body: "<!-- aiq:origin issue=3 model=opus -->" }], "college-picks-bot[bot]");
  assert.deepEqual(m.origin, { issue: "3", model: "opus" });
});
