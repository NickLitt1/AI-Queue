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
const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("AIQ_") && k !== "GITHUB_OUTPUT"));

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

/** Runs run-agent.sh with fake `claude` and `grok` that record their argv; `out` is what grok prints
 * (eof = "EOF" lets the shell expand it, to run something as grok would). */
function launch(env, out = '{"type":"result","subtype":"success","is_error":false,"result":"RESULT: PASS ok"}', code = 0, eof = "'EOF'") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aiq-launch-"));
  for (const cli of ["claude", "grok"]) {
    fs.writeFileSync(path.join(dir, cli), `#!/bin/sh
[ "$1" = --version ] && exit 0
printf '%s\\n' "$@" > ${dir}/${cli}.argv
echo "$GROK_CLAUDE_MCPS_ENABLED" > ${dir}/mcps
cat > ${dir}/${cli}.stdin
cat <<${eof}
${out}
EOF
exit ${code}
`, { mode: 0o755 });
  }
  const r = spawnSync("bash", [path.join(root, "bin/run-agent.sh")], {
    cwd: dir, encoding: "utf8",
    env: { ...baseEnv, CLAUDE_CODE_OAUTH_TOKEN: "x", PATH: `${dir}:${process.env.PATH}`, AIQ_OUT_DIR: path.join(dir, "out"), AIQ_PROMPT: "SECRET-TASK", ...env },
  });
  const read = (f) => (fs.existsSync(path.join(dir, f)) ? fs.readFileSync(path.join(dir, f), "utf8") : null);
  return { r, dir, read };
}

test("model=grok runs Grok Build unattended, with the prompt as a file, not in argv", () => {
  const { r, dir, read } = launch({ AIQ_MODEL: "grok", AIQ_RESUME: "0197-abcd-ef01" });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(read("claude.argv"), null);
  const argv = read("grok.argv").trim().split("\n");
  assert.equal(argv[argv.indexOf("--prompt-file") + 1], path.join(dir, "out/prompt.md"));
  assert.equal(argv[argv.indexOf("--output-format") + 1], "streaming-messages-json");
  assert.equal(argv[argv.indexOf("--resume") + 1], "0197-abcd-ef01");
  assert.equal(argv[argv.indexOf("--deny") + 1], "MCPTool(*)");
  assert.ok(argv.includes("--always-approve") && argv.includes("--trust"));
  assert.ok(!argv.includes("--model"), "plain grok uses the CLI's default model");
  assert.ok(!argv.join(" ").includes("SECRET-TASK"));
  assert.match(read("out/prompt.md"), /SECRET-TASK/);
  assert.match(read("out/result.json"), /RESULT: PASS ok/);
  assert.equal(read("mcps").trim(), "0");
});

test("Grok's tool shells don't force colour on, so gh's JSON stays parseable", () => {
  // What Grok does for each tool command: its own colour variables over the env it was started with.
  const toolShell = (cmd, env) => {
    const { r, read } = launch({
      AIQ_MODEL: "grok", ...env,
      TOOL_CMD: cmd,
    }, '$(FORCE_COLOR=1 CLICOLOR=1 CLICOLOR_FORCE=1 bash -c "$TOOL_CMD" > "$(dirname "$AIQ_OUT_DIR")/tool")', 0, "EOF");
    assert.equal(r.status, 0, r.stderr);
    return read("tool").trim();
  };
  const show = 'echo "[${FORCE_COLOR-}${CLICOLOR_FORCE-}${CLICOLOR-}] [${BASH_ENV-}] [${MARK-}] $(FORCE_COLOR=1 bash -c \'echo "$FORCE_COLOR"\')"';
  assert.equal(toolShell(show, { BASH_ENV: "" }), "[] [] [] 1");
  // A BASH_ENV the host already had still runs, and is what nested shells see.
  const own = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "aiq-bashenv-")), "env.sh");
  fs.writeFileSync(own, "MARK=host\n");
  assert.equal(toolShell(show, { BASH_ENV: own }), `[] [${own}] [host] 1`);
});

test("grok-<version> is passed on; AIQ_MCP=1 keeps MCP", () => {
  const { read } = launch({ AIQ_MODEL: "grok-4.7", AIQ_MCP: "1" });
  assert.match(read("grok.argv"), /--model\ngrok-4\.7\n/);
  assert.doesNotMatch(read("grok.argv"), /MCPTool/);
});

test("every other model still runs Claude, with the prompt on stdin", () => {
  for (const m of [undefined, "sonnet", "opus", "claude-opus-5-6"]) {
    const { r, read } = launch(m ? { AIQ_MODEL: m } : {});
    assert.equal(r.status, 0, r.stderr);
    assert.equal(read("grok.argv"), null);
    assert.match(read("claude.argv"), new RegExp(`--model\\n${m ?? "sonnet"}\\n`));
    assert.match(read("claude.argv"), /--strict-mcp-config\n--disable-slash-commands/);
    assert.match(read("claude.stdin"), /SECRET-TASK/);
  }
});

test("a logged-out Grok fails the job, and finish.mjs says why", () => {
  const { r, dir } = launch({ AIQ_MODEL: "grok" }, '{"type":"result","subtype":"error_during_execution","is_error":true,"num_turns":0,"errors":["Not signed in. To authenticate without a browser, run: grok login --device-code"]}', 1);
  assert.equal(r.status, 1);
  const f = spawnSync("node", [path.join(root, "bin/finish.mjs"), "--exit", "1", "--result", path.join(dir, "out/result.json"), "--agent", "grok"], { encoding: "utf8", env: { ...baseEnv, GITHUB_OUTPUT: "", GITHUB_STEP_SUMMARY: "" } });
  assert.match(f.stdout, /finish: Failed \(Grok is not logged in/);
});
