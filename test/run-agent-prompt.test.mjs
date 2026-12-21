import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
// Inside an agent job the test's own env has the job's AIQ_* (prompt, skill, PR url...): drop them,
// so each test sees only what it sets.
const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("AIQ_")));

/** Runs run-agent.sh with a fake `claude` that just saves its stdin (the prompt). */
function prompt(env, files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aiq-prompt-"));
  const bin = path.join(dir, "bin");
  const repo = path.join(dir, "repo");
  fs.mkdirSync(bin);
  fs.mkdirSync(repo);
  for (const [f, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true });
    fs.writeFileSync(path.join(repo, f), body);
  }
  const saved = path.join(dir, "prompt.txt");
  fs.writeFileSync(path.join(bin, "claude"), `#!/bin/sh\nif [ "$1" = auth ]; then echo '{"loggedIn": ${env.LOGGED_OUT ? "false" : "true"}}'; exit 0; fi\ncat > ${JSON.stringify(saved)}\necho '{"type":"result","subtype":"success","result":"RESULT: PASS ok","num_turns":1,"duration_ms":1}'\n`);
  fs.chmodSync(path.join(bin, "claude"), 0o755);
  const r = spawnSync("bash", [path.join(root, "bin/run-agent.sh")], {
    cwd: repo, encoding: "utf8",
    env: { ...baseEnv, PATH: `${bin}:${process.env.PATH}`, AIQ_OUT_DIR: path.join(dir, "out"), AIQ_TARGET_REPO: "o/r", ...env },
  });
  return { r, text: fs.existsSync(saved) ? fs.readFileSync(saved, "utf8") : "" };
}

test("a skill job on a PR reads the repo's SKILL.md and keeps the note", () => {
  const { r, text } = prompt(
    { AIQ_SKILL: "fix-round", AIQ_PR_URL: "https://github.com/o/r/pull/12", AIQ_ISSUE_URL: "https://github.com/o/r/issues/5", AIQ_PROMPT: "focus on lint", AIQ_JOB_ID: "cq-fix-12-r1" },
    { ".claude/skills/fix-round/SKILL.md": "# fix" },
  );
  assert.equal(r.status, 0, r.stderr);
  assert.match(text, /Run the `fix-round` skill on PR #12, as if invoked as `\/fix-round 12`/);
  assert.match(text, /\.claude\/skills\/fix-round\/SKILL\.md/);
  assert.match(text, /- Pull request: https:\/\/github.com\/o\/r\/pull\/12/);
  assert.match(text, /- Issue: https:\/\/github.com\/o\/r\/issues\/5/);
  assert.match(text, /- Job id: cq-fix-12-r1/);
  assert.match(text, /Note from the requester:\n\nfocus on lint/);
});

test("the repo's .github/ai-queue/preamble.md is added after the base rules", () => {
  const { r, text } = prompt({ AIQ_ISSUE_URL: "https://github.com/o/r/issues/5" }, { ".github/ai-queue/preamble.md": "REPO RULE: never touch prod" });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(text.indexOf("REPO RULE") > 0 && text.indexOf("REPO RULE") < text.indexOf("# This run"));
  assert.match(text, /Work the issue above/);
});

test("a skill the repo doesn't have, a bad name, or no target is refused before claude runs", () => {
  assert.equal(prompt({ AIQ_SKILL: "ship", AIQ_ISSUE_URL: "https://github.com/o/r/issues/5" }).r.status, 2);
  assert.equal(prompt({ AIQ_SKILL: "../x", AIQ_ISSUE_URL: "https://github.com/o/r/issues/5" }).r.status, 2);
  assert.equal(prompt({ AIQ_SKILL: "ship", AIQ_PROMPT: "x" }, { ".claude/skills/ship/SKILL.md": "" }).r.status, 2);
});

test("a PR with no prompt gets the PR task", () => {
  const { text } = prompt({ AIQ_PR_URL: "https://github.com/o/r/pull/12" });
  assert.match(text, /Work the pull request above/);
});

test("a host with no Claude login fails fast with exit 3, before any prompt goes to claude", () => {
  const { r, text } = prompt({ AIQ_PROMPT: "x", LOGGED_OUT: "1", CLAUDE_CODE_OAUTH_TOKEN: "", ANTHROPIC_API_KEY: "" });
  assert.equal(r.status, 3);
  assert.equal(text, "");
  assert.match(r.stdout + r.stderr, /Claude is not logged in/);
});

test("a skill job with no note still builds its prompt (it used to exit 2 silently)", () => {
  const { r, text } = prompt(
    { AIQ_SKILL: "ship", AIQ_ISSUE_URL: "https://github.com/o/r/issues/7", AIQ_JOB_ID: "", AIQ_RUN_URL: "" },
    { ".claude/skills/ship/SKILL.md": "# ship" },
  );
  assert.equal(r.status, 0, r.stderr);
  assert.match(text, /Run the `ship` skill on issue #7/);
  assert.doesNotMatch(text, /Note from the requester/);
});
