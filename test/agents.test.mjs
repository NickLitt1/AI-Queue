import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { agentProblems, launchSpec, listAgents, loadAgent, resolveAgent } from "../lib/agents.mjs";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(AIQ_|GITHUB_|BASH_ENV|FORCE_COLOR|CLICOLOR|GH_FORCE)/.test(k)));
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "aiq-agents-"));
const TOKEN = "ghp_" + "a1B2".repeat(9);

/** A control repo's agents/ folder holding `files` ({name: object}). */
function agentsDir(files) {
  const dir = tmp();
  for (const [n, def] of Object.entries(files)) fs.writeFileSync(path.join(dir, `${n}.json`), JSON.stringify(def));
  return dir;
}
const minimal = (extra = {}) => ({ command: ["newcli", "run"], prompt: "stdin", output: "text", ...extra });

/** Runs a job with an agent AI-Queue has never heard of: only a program on PATH and its agent file. */
function job(script, { def = minimal(), env = {} } = {}) {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, "newcli"), `#!/usr/bin/env bash\n[[ "$1" == --version ]] && { echo 1.0; exit 0; }\n${script}\n`, { mode: 0o755 });
  const e = { ...baseEnv, PATH: `${dir}:${process.env.PATH}`, AIQ_AGENTS_DIR: agentsDir({ newcli: def }), GITHUB_OUTPUT: path.join(dir, "gh-out") };
  const out = path.join(dir, "out");
  const r = spawnSync("bash", [path.join(root, "bin/run-agent.sh")], { cwd: dir, encoding: "utf8", env: { ...e, AIQ_OUT_DIR: out, AIQ_AGENT: "newcli", AIQ_PROMPT: "THE-TASK", ...env } });
  const read = (f) => (fs.existsSync(path.join(dir, f)) ? fs.readFileSync(path.join(dir, f), "utf8") : null);
  const error = read("gh-out")?.match(/^error=(.*)$/m)?.[1] ?? "";
  const fin = spawnSync("node", [path.join(root, "bin/finish.mjs"), "--exit", String(r.status), "--result", path.join(out, "result.json"),
    "--stderr", path.join(out, "stderr.log"), "--agent", "newcli", "--setup-error", error], { encoding: "utf8", env: { ...e, GITHUB_OUTPUT: "", GITHUB_STEP_SUMMARY: "" } });
  return { r, read, finish: fin.stdout.trim(), kept: r.stdout + r.stderr + ["transcript.jsonl", "result.json", "stderr.log"].map((f) => read(`out/${f}`) ?? "").join("\n") };
}

test("the built-in agent files are valid, and run-agent.sh knows no agent by name", () => {
  assert.deepEqual(listAgents(), ["claude", "grok"]);
  for (const n of listAgents()) assert.equal(loadAgent(n).name, n);
  const sh = fs.readFileSync(path.join(root, "bin/run-agent.sh"), "utf8").split("\n").filter((l) => !l.startsWith("#")).join("\n").replaceAll(".claude/skills", "");
  assert.doesNotMatch(sh, /claude|grok/i);
});

test("resolveAgent: agent, model, both or neither", () => {
  const userDir = agentsDir({ codex: minimal({ model: { args: ["-m", "{model}"] } }) });
  const pick = (x) => { const { def, model } = resolveAgent({ userDir, ...x }); return `${def.name}:${model}`; };
  assert.equal(pick({}), "claude:sonnet");
  assert.equal(pick({ agent: "claude" }), "claude:sonnet");
  // From before `agent` existed: the model alone.
  for (const m of ["sonnet", "opus", "haiku", "claude-opus-5-6"]) assert.equal(pick({ model: m }), `claude:${m}`);
  assert.equal(pick({ model: "grok" }), "grok:");
  assert.equal(pick({ model: "grok-4.7" }), "grok:grok-4.7");
  assert.equal(pick({ agent: "codex" }), "codex:");
  assert.equal(pick({ agent: "codex", model: "o9" }), "codex:o9");
});

test("auto is reserved: it means the queue chooses, so agents/auto.json is not an agent", () => {
  const userDir = agentsDir({ auto: minimal() });
  assert.throws(() => loadAgent("auto", userDir), /reserved/);
  assert.ok(!listAgents(userDir).includes("auto"));
  assert.throws(() => resolveAgent({ agent: "auto", userDir }), /reserved/);
});

test("resolveAgent: anything it can't place is an error, never a guess", () => {
  const userDir = agentsDir({ codex: minimal(), claude: minimal() });
  const fails = (x, re) => assert.throws(() => resolveAgent({ userDir, ...x }), re);
  fails({ model: "codex" }, /can't tell which agent runs model 'codex'.*codex/);
  fails({ agent: "nope" }, /unknown agent 'nope' \(known: claude, grok, codex\)/);
  fails({ agent: "../x" }, /bad agent name/);
  fails({ agent: "codex", model: "o9" }, /no "model" setting/);
  fails({ agent: "codex", model: "a b" }, /bad model name/);
  fails({ agent: "claude" }, /built-in agent; give your file another name/);
});

test("agentProblems names each mistake in a file", () => {
  assert.deepEqual(agentProblems(minimal()), []);
  const has = (def, re) => assert.match(agentProblems(def).join("\n"), re);
  has(minimal({ command: "newcli run" }), /command must be a list/);
  has(minimal({ promt: "stdin" }), /unknown key promt/);
  has(minimal({ prompt: "file" }), /needs \{prompt_file\}/);
  has(minimal({ command: ["x", "{prompt_file}"] }), /prompt must be "file"/);
  has(minimal({ output: "json" }), /output must be one of/);
  has(minimal({ model: { args: ["-m"] } }), /\{model\}/);
  has(minimal({ failures: { limit: "(" } }), /failures\.limit/);
  has(minimal({ env: { A: 1 } }), /env must be/);
  has(minimal({ impliedBy: "x" }), /unknown key impliedBy/);
  has([], /JSON object/);
});

test("launchSpec: Claude's and Grok's full command lines", () => {
  const c = launchSpec(loadAgent("claude"), { model: "opus", promptFile: "/p" });
  assert.deepEqual(c.argv.slice(0, 8), ["claude", "-p", "--output-format", "stream-json", "--verbose", "--permission-mode", "bypassPermissions", "--dangerously-skip-permissions"]);
  assert.ok(JSON.parse(c.argv[c.argv.indexOf("--settings") + 1]).permissions.deny.includes("Workflow"));
  assert.deepEqual(c.argv.slice(-4), ["--model", "opus", "--strict-mcp-config", "--disable-slash-commands"]);
  const g = launchSpec(loadAgent("grok"), { promptFile: "/p", mcp: true, resume: "0197-abcd" });
  assert.equal(g.argv[2], "/p");
  assert.deepEqual(g.argv.slice(-2), ["--resume", "0197-abcd"]);
  assert.ok(!g.argv.includes("--deny") && !("GROK_CLAUDE_MCPS_ENABLED" in g.env) && g.env.GROK_CLAUDE_SKILLS_ENABLED === "0");
  assert.throws(() => launchSpec({ ...minimal(), name: "n" }, { resume: "0197-abcd" }), /can't resume/);
});

test("a new CLI needs only its agent file: prompt in, log and RESULT out", () => {
  const { r, read, finish } = job(`cat > got; printf '%s\\n' "$@" "$MODE" > argv; echo working; echo 'RESULT: PARKED https://github.com/o/r/pull/3'`,
    { def: minimal({ env: { MODE: "a=b c" }, model: { args: ["-m", "{model}"], default: "m1" } }) });
  assert.equal(r.status, 0, r.stderr);
  assert.match(read("got"), /THE-TASK/);
  assert.equal(read("argv"), "run\n-m\nm1\na=b c\n");
  assert.match(r.stdout, /│ working/);
  assert.equal(finish, "finish: In review (RESULT: PARKED)");
});

test("text output: an exit code beats an earlier RESULT line, and stderr says why", () => {
  assert.equal(job("echo 'RESULT: PASS'; echo 'boom: disk on fire' >&2; exit 4").finish, "finish: Failed (newcli: boom: disk on fire)");
  const def = minimal({ label: "New", login: { fix: "newcli login" }, failures: { login: "please log in", limit: "quota exceeded" } });
  assert.equal(job("echo 'Please log in' >&2; exit 1", { def }).finish, "finish: Failed (New is not logged in on this runner (newcli login))");
  assert.match(job("echo 'Quota exceeded, resets 3pm' >&2; exit 1", { def }).finish, /New usage limit reached \(resets 3pm\)/);
});

test("text output: a RESULT line quoted early in the output isn't the verdict", () => {
  assert.equal(job("echo 'RESULT: PASS from a file I read'; seq 30").finish, "finish: Needs human (no RESULT: line)");
});

test("text output: secrets are redacted on stdout and stderr, coloured or spanning lines", () => {
  const key = "-----BEGIN RSA PRIVATE KEY-----\\nMIIsecretbody\\n-----END RSA PRIVATE KEY-----";
  const { kept } = job(`for fd in 1 2; do printf '\\033[31m${TOKEN}\\033[0m\\n${key}\\nafter\\n' >&$fd; done; echo '::stop-commands::x'; echo 'RESULT: PASS'`);
  assert.ok(!kept.includes(TOKEN) && !kept.includes("MIIsecretbody"), kept);
  assert.equal(kept.match(/^stderr│ after$/gm).length, 1);
  assert.match(kept, /│ \[REDACTED:private-key\]\n│ after/);
  assert.doesNotMatch(kept, /^::stop/m);
});

test("a missing CLI, a failed login check and a bad file fail before the run, with the reason", () => {
  let x = job("", { def: minimal({ command: ["not-installed-cli"] }) });
  assert.equal(x.r.status, 127);
  assert.match(x.finish, /Failed \(newcli is not installed on .*not-installed-cli is not on this runner's PATH/);
  x = job("echo who@example.com; exit 1", { def: minimal({ login: { command: ["newcli", "status"], fix: "newcli login" } }) });
  assert.equal(x.r.status, 3);
  assert.match(x.finish, /newcli is not logged in on .*newcli login/);
  assert.ok(!x.kept.includes("who@example.com"), "the check's own output stays out of the log");
  x = job("", { def: { command: "newcli" } });
  assert.equal(x.r.status, 2);
  assert.match(x.finish, /Failed \(agents\/newcli\.json: command must be a list/);
});

test("a process left holding stderr doesn't hang the job", () => {
  const t = Date.now();
  const { r, finish } = job("sleep 40 > /dev/null & echo 'RESULT: PASS'");
  assert.equal(r.status, 0);
  assert.equal(finish, "finish: Done (RESULT: PASS)");
  assert.ok(Date.now() - t < 20_000);
});

/** Runs agent-test.mjs on a fake CLI that acts like an agent (or misbehaves). */
function agentTest(script, def = minimal()) {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, "newcli"), `#!/usr/bin/env bash\n[[ "$1" == --version ]] && { echo "secret-banner 1.2.3"; exit 0; }\n${script}\n`, { mode: 0o755 });
  return spawnSync("node", [path.join(root, "bin/agent-test.mjs"), "newcli", "--agents-dir", agentsDir({ newcli: def }), "--timeout", "15"], {
    encoding: "utf8", env: { ...baseEnv, PATH: `${dir}:${process.env.PATH}` },
  });
}

test("agent-test passes a working agent", () => {
  const r = agentTest("bash aiq-check.sh; echo 'RESULT: PASS aiq agent test'");
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /newcli: ready/);
  assert.match(r.stdout, /run-agent: newcli 1\.2\.3 · /);
  assert.doesNotMatch(r.stdout, /secret-banner/);
});

test("agent-test catches the problems a new agent brings", () => {
  const fails = (script, re, def) => {
    const r = agentTest(script, def);
    assert.equal(r.status, 1, r.stdout);
    assert.match(r.stdout, re);
  };
  // What Grok Build does: colour forced on in tool shells, and output as byte arrays.
  fails("FORCE_COLOR=1 sh aiq-check.sh; echo 'RESULT: PASS'", /✗ tool shell doesn't force colour/, minimal({ plainToolShells: false }));
  fails("bash aiq-check.sh | node -e 'console.log(JSON.stringify([...require(\"fs\").readFileSync(0)]))'; echo 'RESULT: PASS'", /✗ secrets .* as a list of bytes/);
  fails("bash aiq-check.sh", /✗ final RESULT: line was read/);
  fails("echo 'RESULT: PASS I did it'", /✗ agent can run a command/);
  fails("exit 5", /✗ run ended by itself, exit 0: exit 5/);
  fails("", /✗ agent file is valid: .*output must be/, minimal({ output: "nope" }));
});

test("a setup error can't replace the verdict of a run that has a result", () => {
  // An agent working on AI-Queue runs these tests inside its job; they write `error=` to $GITHUB_OUTPUT.
  const { r, read, finish } = job(`echo "error=fake" >> "\${GITHUB_OUTPUT:-unset}"; echo 'RESULT: BLOCKED no key needs-human=secret'`);
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(read("gh-out") ?? "", /fake/, "the agent doesn't get the step's output file");
  assert.equal(finish, "finish: Needs human (needs-human=secret)");
  const dir = tmp();
  fs.writeFileSync(path.join(dir, "result.json"), JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "RESULT: PASS" }));
  const fin = (...a) => spawnSync("node", [path.join(root, "bin/finish.mjs"), "--setup-error", "not logged in", ...a], { encoding: "utf8", env: baseEnv }).stdout.trim();
  assert.equal(fin("--exit", "0", "--result", path.join(dir, "result.json")), "finish: Done (RESULT: PASS)");
  assert.equal(fin("--exit", "3", "--result", path.join(dir, "none.json")), "finish: Failed (not logged in)");
});
