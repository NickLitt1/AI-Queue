import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { needsHumanComment, needsHumanMarker } from "../lib/needs-human.mjs";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const RUN = "https://github.com/o/ctl/actions/runs/50359834004";

// Fake gh: logs each call; `api <path> --paginate` prints $FAKE_SEEN (the ids of marker comments).
// With `existing` (a comment body already there), it matches the marker the query asks for, as GitHub's would.
function run(resultText, { seen = "", existing = "", attempt = "1", extra = [], ghFails = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aiq-nh-"));
  const log = path.join(dir, "calls.jsonl");
  fs.writeFileSync(path.join(dir, "gh"), `#!/usr/bin/env node
const fs=require("fs");const a=process.argv.slice(2);fs.appendFileSync(${JSON.stringify(log)},JSON.stringify(a)+"\\n");
if(${ghFails}){console.error("HTTP 403");process.exit(1)}
if(a[0]==="api"&&a.includes("--paginate")){const q=a[a.length-1].match(/contains\\((".*")\\)/);
process.stdout.write(q&&${JSON.stringify(existing)}.includes(JSON.parse(q[1]))?"1":${JSON.stringify(seen)});process.exit(0)}
process.exit(0);
`);
  fs.chmodSync(path.join(dir, "gh"), 0o755);
  const result = path.join(dir, "result.json");
  fs.writeFileSync(result, JSON.stringify({ type: "result", subtype: "success", result: resultText }));
  const r = spawnSync("node", [path.join(root, "bin/finish.mjs"), "--exit", "0", "--result", result, ...extra], {
    encoding: "utf8",
    env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, GITHUB_OUTPUT: path.join(dir, "out"), GITHUB_STEP_SUMMARY: path.join(dir, "s.md"), GITHUB_RUN_ATTEMPT: attempt },
  });
  const calls = fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
  const outputs = fs.readFileSync(path.join(dir, "out"), "utf8");
  return { r, calls, outputs };
}
const target = ["--repo", "o/r", "--issue", "4272", "--pr", "", "--job-id", "aiq-ship-4272-pickup-g1", "--run-url", RUN];
const posts = (calls) => calls.filter((c) => c[0] === "api" && c.includes("POST"));

test("a PARTIAL run posts one comment with the job id, the RESULT line and the run link", () => {
  const line = "RESULT: PARTIAL commit 49a6d3a93 on issue-4272 is local only and unchecked";
  const { r, calls } = run(`work…\n${line}`, { extra: target });
  assert.equal(r.status, 0, r.stderr);
  const p = posts(calls);
  assert.equal(p.length, 1);
  assert.ok(p[0].includes("repos/o/r/issues/4272/comments"));
  const body = p[0].find((a) => a.startsWith("body="));
  assert.match(body, /`aiq-ship-4272-pickup-g1`/);
  assert.ok(body.includes(line));
  assert.ok(body.includes(RUN));
  assert.ok(body.includes(needsHumanMarker("aiq-ship-4272-pickup-g1")));
});

test("the same job id is only explained once", () => {
  const { calls } = run("RESULT: BLOCKED needs-human=go", { seen: "123\n", extra: target });
  assert.equal(posts(calls).length, 0);
  assert.ok(calls.some((c) => c.some((a) => a.includes("aiq:needs-human job=aiq-ship-4272-pickup-g1"))));
});

test("Done, In review and Failed runs, and runs without --repo, post nothing", () => {
  assert.equal(run("RESULT: PASS", { extra: target }).calls.length, 0);
  assert.equal(run("RESULT: PARKED https://github.com/o/r/pull/9", { extra: target }).calls.length, 0);
  assert.equal(run("RESULT: PARTIAL x").calls.length, 0);
});

test("a PR-only job comments on the PR; no job id falls back to the run id", () => {
  const { calls } = run("RESULT: FAIL ci red", { extra: ["--repo", "o/r", "--issue", "", "--pr", "9", "--job-id", "", "--run-url", RUN] });
  const p = posts(calls);
  assert.ok(p[0].includes("repos/o/r/issues/9/comments"));
  assert.ok(p[0].find((a) => a.startsWith("body=")).includes(needsHumanMarker("run-50359834004")));
});

test("a gh failure is a warning, not a failed step", () => {
  const { r } = run("RESULT: PARTIAL x", { extra: target, ghFails: true });
  assert.equal(r.status, 0);
  assert.match(r.stdout, /^::warning title=Needs-human comment failed::.*HTTP 403/m);
});

test("needsHumanComment fences agent text and names a missing RESULT line", () => {
  const b = needsHumanComment({ jobId: "j1", why: "no RESULT: line", line: null, runUrl: RUN });
  assert.match(b, /the agent gave no RESULT: line/);
  const c = needsHumanComment({ jobId: "j1", why: "RESULT: FAIL", line: "RESULT: FAIL ```` @someone", runUrl: RUN });
  assert.match(c, /^`````text$/m);
});

test("a comment that can't be posted is reported, so the workflow can fail the run", () => {
  const { r, outputs } = run("RESULT: BLOCKED needs-human=secret", { ghFails: true, extra: target });
  assert.equal(r.status, 0);
  assert.match(outputs, /^comment_failed=true$/m);
  assert.doesNotMatch(run("RESULT: BLOCKED needs-human=secret", { extra: target }).outputs, /comment_failed/);
});

test("the comment names work that was not pushed", () => {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "aiq-up-")), "unpushed.txt");
  fs.writeFileSync(f, `room-server ${"a".repeat(40)} 1\n`);
  fs.writeFileSync(path.join(path.dirname(f), "unpushed-state"), "artifact\n");
  const { calls } = run("RESULT: BLOCKED needs-human=secret", { extra: [...target, "--unpushed", f] });
  assert.match(posts(calls)[0].find((a) => a.startsWith("body=")), /not pushed: `room-server \(1 commit\)`.*work\.bundle/);
});

test("unpushed work is reported however the run ended, and says where the commits are", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aiq-up-")), f = path.join(dir, "unpushed.txt");
  fs.writeFileSync(f, `feat ${"a".repeat(40)} 2\n`);
  const body = (state, result = "RESULT: PASS") => {
    fs.rmSync(path.join(dir, "unpushed-state"), { force: true });
    if (state) fs.writeFileSync(path.join(dir, "unpushed-state"), `${state}\n`);
    const p = posts(run(result, { extra: [...target, "--unpushed", f] }).calls);
    assert.equal(p.length, 1, `${state} ${result}`);
    return p[0].find((a) => a.startsWith("body="));
  };
  const pass = body("artifact");
  assert.match(pass, /ended in \*\*Done\*\*.*left work that was not pushed/);
  assert.match(pass, /It is saved as `work\.bundle`/);
  assert.ok(pass.includes("<!-- aiq:unpushed job=aiq-ship-4272-pickup-g1 run=50359834004 attempt=1 -->"));
  assert.ok(!pass.includes("aiq:needs-human"));
  for (const line of ["RESULT: PARKED https://github.com/o/r/pull/9", "RESULT: BLOCKED wait=infra", "no result line"]) body("artifact", line);
  for (const state of ["failed", null]) {
    assert.match(body(state), /Saving it failed/);
    assert.doesNotMatch(body(state), /is saved as/);
  }
  const held = body("runner /home/x/.cache/ai-queue/kept/1-1");
  assert.match(held, /was not uploaded/);
  assert.doesNotMatch(held, /\/home\/x/);
});

test("a re-run that leaves unpushed work gets its own comment; the same attempt only one", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aiq-up-")), f = path.join(dir, "unpushed.txt");
  fs.writeFileSync(f, `feat ${"a".repeat(40)} 1\n`);
  const extra = [...target, "--unpushed", f];
  const first = posts(run("RESULT: PASS", { extra }).calls)[0].find((a) => a.startsWith("body="));
  assert.equal(posts(run("RESULT: PASS", { extra, existing: first }).calls).length, 0);
  assert.equal(posts(run("RESULT: PASS", { extra, existing: first, attempt: "2" }).calls).length, 1);
});
