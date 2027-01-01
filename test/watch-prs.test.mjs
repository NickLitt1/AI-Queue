import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

/** A fake `gh` on PATH that serves PR lists from state.json and records every call. */
function fakeGh(prs) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aiq-watch-"));
  const state = path.join(dir, "state.json");
  fs.writeFileSync(state, JSON.stringify({ prs, calls: [] }));
  fs.writeFileSync(path.join(dir, "gh"), `#!/usr/bin/env node
const fs=require("fs");const st=JSON.parse(fs.readFileSync(${JSON.stringify(state)},"utf8"));
const a=process.argv.slice(2);st.calls.push(a);fs.writeFileSync(${JSON.stringify(state)},JSON.stringify(st));
if(a[0]==="api"&&a[1]==="user"){console.log("me");process.exit(0)}
if(a[0]==="pr"&&a[1]==="list"){console.log(JSON.stringify(st.prs[a[a.indexOf("-R")+1]]||[]));process.exit(0)}
if((a[0]==="pr"&&a[1]==="comment")||(a[0]==="workflow"&&a[1]==="run"))process.exit(0);
process.exit(9);
`);
  fs.chmodSync(path.join(dir, "gh"), 0o755);
  return { dir, calls: () => JSON.parse(fs.readFileSync(state, "utf8")).calls };
}
const watch = (g, ...args) => spawnSync("node", [path.join(root, "bin/watch-prs.mjs"), "--control", "o/ops", ...args], {
  encoding: "utf8", env: { ...process.env, PATH: `${g.dir}:${process.env.PATH}`, GITHUB_STEP_SUMMARY: path.join(g.dir, "sum.md") },
});
const failing = (n, comments = []) => ({
  number: n, url: `https://github.com/o/r/pull/${n}`, headRefName: `b${n}`, baseRefName: "main", headRefOid: `sha${n}xxxxxxxx`,
  mergeable: "MERGEABLE", statusCheckRollup: [{ __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "FAILURE", detailsUrl: "https://x/1" }],
  comments,
});

test("dispatches a fix round with the origin issue and model, then posts the round marker", () => {
  const g = fakeGh({ "o/r": [failing(5, [{ author: { login: "me" }, body: "<!-- aiq:origin issue=42 model=opus -->" }])] });
  const r = watch(g, "--repos", "o/r");
  assert.equal(r.status, 0, r.stderr + r.stdout);
  const calls = g.calls();
  const run = calls.find((c) => c[0] === "workflow");
  assert.ok(run, "workflow run called");
  assert.ok(run.includes("repo=o/r") && run.includes("ref=b5") && run.includes("pr=5") && run.includes("issue=42") && run.includes("model=opus"));
  assert.match(run.find((x) => x.startsWith("prompt=")), /Fix round 1 for PR #5/);
  const c = calls.find((x) => x[0] === "pr" && x[1] === "comment");
  assert.equal(c[c.indexOf("-R") + 1], "o/r");
  assert.match(c[c.indexOf("--body") + 1], /<!-- aiq:fix sha=sha5xxxxxxxx round=1 kind=ci -->/);
  assert.match(fs.readFileSync(path.join(g.dir, "sum.md"), "utf8"), /o\/r#5 \| fix/);
});

test("dry run decides but dispatches nothing", () => {
  const g = fakeGh({ "o/r": [failing(5)] });
  const r = watch(g, "--repos", "o/r", "--dry-run");
  assert.equal(r.status, 0);
  assert.match(r.stdout, /o\/r#5: fix/);
  assert.ok(!g.calls().some((c) => c[0] === "workflow" || c[1] === "comment"));
});

test("past max rounds it comments once and stops", () => {
  const prior = [1, 2].map((i) => ({ author: { login: "me" }, body: `<!-- aiq:fix sha=old${i} round=${i} -->` }));
  const g = fakeGh({ "o/r": [failing(6, prior)] });
  const r = watch(g, "--repos", "o/r", "--max-rounds", "2");
  assert.equal(r.status, 0, r.stdout);
  const calls = g.calls();
  assert.ok(!calls.some((c) => c[0] === "workflow"));
  const c = calls.find((x) => x[1] === "comment");
  assert.equal(c[c.indexOf("-R") + 1], "o/r");
  assert.match(c[c.indexOf("--body") + 1], /aiq:gave-up/);
});

test("refuses to run without repos or with a bad repo", () => {
  const g = fakeGh({});
  assert.equal(watch(g, "--repos", "").status, 1);
  assert.equal(watch(g, "--repos", "o/r;x").status, 1);
});

test("give-up moves the item on the repo's own board from --projects", () => {
  const prior = [{ author: { login: "me" }, body: "<!-- aiq:origin issue=42 model=opus -->" },
    ...[1, 2].map((i) => ({ author: { login: "me" }, body: `<!-- aiq:fix sha=old${i} round=${i} -->` }))];
  const g = fakeGh({ "o/r": [failing(6, prior)] });
  const r = watch(g, "--repos", "o/r", "--max-rounds", "2", "--project-owner", "o", "--project-number", "2", "--projects", '{"o/r": 3}');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const view = g.calls().find((c) => c[0] === "project" && c[1] === "view");
  assert.ok(view, "board touched");
  assert.equal(view[2], "3");
  assert.equal(watch(g, "--repos", "o/r", "--projects", "[1]").status, 1);
});

test("a fix round goes back to the agent that opened the PR, and names it only when the marker does", () => {
  const run = (marker) => {
    const g = fakeGh({ "o/r": [failing(5, [{ author: { login: "me" }, body: marker }])] });
    const r = watch(g, "--repos", "o/r");
    assert.equal(r.status, 0, r.stderr + r.stdout);
    return g.calls().find((c) => c[0] === "workflow");
  };
  let c = run("<!-- aiq:origin issue=42 agent=codex model=vendor/m-1:x -->");
  assert.ok(c.includes("agent=codex") && c.includes("model=vendor/m-1:x") && c.includes("issue=42"), c.join(" "));
  // No model named: the agent's own default, not the watcher's Claude one. No issue: still the same agent.
  c = run("<!-- aiq:origin issue=none agent=codex model=default -->");
  assert.ok(c.includes("agent=codex") && c.includes("model=") && c.includes("issue="), c.join(" "));
  // Markers from before `agent`, on control repos whose agent.yml may not have that input.
  c = run("<!-- aiq:origin issue=42 model=grok -->");
  assert.ok(c.includes("model=grok") && !c.some((x) => x.startsWith("agent=")), c.join(" "));
  assert.ok(run("<!-- aiq:origin issue=42 model=default -->").includes("model=sonnet"));
});
