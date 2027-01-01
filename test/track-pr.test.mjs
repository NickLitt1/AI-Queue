import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

function setup(view, resultText, extraEnv = {}, extraArgs = []) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aiq-track-"));
  const log = path.join(dir, "calls.jsonl");
  fs.writeFileSync(path.join(dir, "gh"), `#!/usr/bin/env node
const fs=require("fs");const a=process.argv.slice(2);fs.appendFileSync(${JSON.stringify(log)},JSON.stringify(a)+"\\n");
if(a[0]==="api"&&a[1]==="user"){console.log("me");process.exit(0)}
if(a[0]==="pr"&&a[1]==="view"){console.log(${JSON.stringify(JSON.stringify(view))});process.exit(0)}
process.exit(0);
`);
  fs.chmodSync(path.join(dir, "gh"), 0o755);
  const result = path.join(dir, "result.json");
  fs.writeFileSync(result, JSON.stringify({ result: resultText }));
  const r = spawnSync("node", [path.join(root, "bin/track-pr.mjs"), "--repo", "o/r", "--result", result, "--issue", "12", "--model", "sonnet", ...extraArgs], {
    encoding: "utf8", env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, GH_TOKEN: "", ...extraEnv },
  });
  const calls = fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
  return { r, calls };
}

test("labels the PR and posts one origin marker", () => {
  const { r, calls } = setup({ state: "OPEN", labels: [], comments: [] }, "RESULT: PARKED https://github.com/o/r/pull/9");
  assert.equal(r.status, 0, r.stderr);
  assert.ok(calls.some((c) => c[0] === "api" && c.includes("repos/o/r/issues/9/labels") && c.includes("labels[]=ai-queue")));
  const view = calls.find((c) => c[0] === "pr" && c[1] === "view");
  const c = calls.find((x) => x[1] === "comment");
  assert.equal(view[view.indexOf("-R") + 1], "o/r");
  assert.equal(c[c.indexOf("-R") + 1], "o/r");
  assert.match(c[c.indexOf("--body") + 1], /<!-- aiq:origin issue=12 model=sonnet -->/);
});

test("an already tracked PR is left alone; no PR link means nothing to do", () => {
  const tracked = { state: "OPEN", labels: [{ name: "ai-queue" }], comments: [{ author: { login: "me" }, body: "<!-- aiq:origin issue=12 model=sonnet -->" }] };
  let { calls } = setup(tracked, "RESULT: PARKED https://github.com/o/r/pull/9");
  assert.ok(!calls.some((c) => (c[0] === "api" && c[1] === "-X") || c[1] === "comment"));
  ({ calls } = setup(tracked, "RESULT: PASS no PR"));
  assert.equal(calls.length, 0);
});

test("with an App token: AIQ_LOGIN names the bot, and its GraphQL comment login still counts", () => {
  // gh pr view --json comments shows an App's comments as author.login "name", not "name[bot]".
  const tracked = { state: "OPEN", labels: [{ name: "ai-queue" }], comments: [{ author: { login: "college-picks-bot" }, body: "<!-- aiq:origin issue=12 model=sonnet -->" }] };
  const { r, calls } = setup(tracked, "RESULT: PARKED https://github.com/o/r/pull/9", { AIQ_LOGIN: "college-picks-bot[bot]" });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!calls.some((c) => c[0] === "api" && c[1] === "user"), "an installation token can't call GET /user");
  assert.ok(!calls.some((c) => c[1] === "comment"), "the bot's own marker is recognised; no second one");
});

test("a failed gh call is a warning and a line in the run summary", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aiq-track-"));
  const summary = path.join(dir, "summary.md");
  fs.writeFileSync(path.join(dir, "gh"), `#!/usr/bin/env node
const a=process.argv.slice(2);
if(a[0]==="api"&&a[1]==="user"){console.log("me");process.exit(0)}
console.error("no repo-scoped App token: no target repo: pass --repo <owner>/<name>");
process.exit(3);
`);
  fs.chmodSync(path.join(dir, "gh"), 0o755);
  const result = path.join(dir, "result.json");
  fs.writeFileSync(result, JSON.stringify({ result: "RESULT: PARKED https://github.com/o/r/pull/9" }));
  const r = spawnSync("node", [path.join(root, "bin/track-pr.mjs"), "--repo", "o/r", "--result", result], {
    encoding: "utf8",
    env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, GH_TOKEN: "", AIQ_LOGIN: "", GITHUB_STEP_SUMMARY: summary },
  });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /::warning title=PR tracking failed::gh pr view: exit 3: no repo-scoped App token: no target repo/);
  // Indented code block: GitHub's Markdown summary would drop `<owner>/<name>` from a plain line.
  assert.equal(
    fs.readFileSync(summary, "utf8"),
    "PR tracking failed:\n\n    gh pr view: exit 3: no repo-scoped App token: no target repo: pass --repo <owner>/<name>\n",
  );
});

test("the origin marker names the agent when the job did", () => {
  const { calls } = setup({ state: "OPEN", labels: [], comments: [] }, "RESULT: PARKED https://github.com/o/r/pull/9", {}, ["--agent", "codex"]);
  const c = calls.find((x) => x[1] === "comment");
  assert.match(c[c.indexOf("--body") + 1], /<!-- aiq:origin issue=12 agent=codex model=sonnet -->/);
});
