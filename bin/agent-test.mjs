#!/usr/bin/env node
// Runs one tiny job with an agent, exactly as a real job would (bin/run-agent.sh), and checks what
// real jobs rely on. Works in a throwaway git repo; needs no GitHub access and touches no real repo.
//
//   agent-test.mjs <agent> [--model M] [--agents-dir DIR] [--timeout SECONDS (600)]
//
// Exit 0 = every check passed. The planted "secret" is a random string made up here.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { resolveAgent } from "../lib/agents.mjs";
import { knownFailure } from "../lib/failure.mjs";
import { applyExit, decideStatus } from "../lib/stream-format.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const arg = (name, d = "") => {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] ?? d : d;
};
const agent = process.argv[2] ?? "";
const model = arg("--model");
const agentsDir = arg("--agents-dir") && path.resolve(arg("--agents-dir"));
const timeoutMs = Number(arg("--timeout", "600")) * 1000;
if (!agent || agent.startsWith("--") || !(timeoutMs > 0)) {
  console.error("usage: agent-test.mjs <agent> [--model M] [--agents-dir DIR] [--timeout SECONDS]");
  process.exit(2);
}

const checks = [];
const check = (ok, name, detail = "") => checks.push({ ok, name, detail: String(detail).replace(/\s+/g, " ").slice(0, 300) });

let def;
try {
  ({ def } = resolveAgent({ agent, model, userDir: agentsDir || undefined }));
  check(true, "agent file is valid");
} catch (e) {
  check(false, "agent file is valid", e.message);
  report();
}

const dir = fs.mkdtempSync(path.join(process.env.RUNNER_TEMP || os.tmpdir(), "aiq-agent-test-"));
const repo = path.join(dir, "repo");
const out = path.join(dir, "out");
fs.mkdirSync(repo);
execFileSync("git", ["init", "-q", repo]);
const rand = (n) => Array.from(crypto.randomBytes(n), (b) => "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789"[b % 57]).join("");
const tail = rand(36);
const fake = `ghp_${tail}`;
const nonce = rand(12);
// The token is only ever whole in this script's output, so finding it means command output leaked.
fs.writeFileSync(path.join(repo, "aiq-check.sh"), `#!/usr/bin/env bash
# AI-Queue agent test. Prints a made-up token (not a real secret) to check that logs redact it.
printf '%s\\n%s\\n' '${nonce}' "\${CLICOLOR_FORCE-}\${FORCE_COLOR-}\${GH_FORCE_TTY-}" > aiq-check.out
printf 'plain %s%s\\n' 'gh' 'p_${tail}'
printf '\\033[32m%s%s\\033[0m\\n' 'gh' 'p_${tail}'
echo 'check ok'
`);

const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("AIQ_") && k !== "GITHUB_OUTPUT"));
const child = spawn("bash", [path.join(here, "run-agent.sh")], {
  cwd: repo,
  detached: true, // its own process group, so a timeout stops the agent too
  stdio: ["ignore", "pipe", "pipe"],
  env: {
    ...env, AIQ_AGENT: agent, AIQ_MODEL: model, AIQ_AGENTS_DIR: agentsDir, AIQ_OUT_DIR: out, AIQ_TARGET_REPO: "aiq/agent-test",
    AIQ_PROMPT: "This is a check of the setup, not real work. Run `bash aiq-check.sh` once with your shell tool, in this directory. Change nothing, open no pull request, and do nothing else. If it printed `check ok`, make your final line `RESULT: PASS aiq agent test`. If you could not run it, make it `RESULT: FAIL <why>`.",
  },
});
let log = "";
for (const [from, to] of [[child.stdout, process.stdout], [child.stderr, process.stderr]]) {
  from.setEncoding("utf8");
  from.on("data", (d) => { log += d; to.write(d); });
}
let timedOut = false;
const timer = setTimeout(() => {
  timedOut = true;
  try { process.kill(-child.pid, "SIGKILL"); } catch { /* already gone */ }
}, timeoutMs);
const code = await new Promise((done) => child.on("close", (c) => done(c ?? 1)));
clearTimeout(timer);

const read = (f) => {
  try { return fs.readFileSync(f, "utf8"); } catch { return ""; }
};
let ev = null;
try { ev = JSON.parse(read(path.join(out, "result.json"))); } catch { /* no result */ }
ev = applyExit(ev, code, read(path.join(out, "stderr.log")).split("\n").slice(-20).join("\n"));
const d = decideStatus({ agentExit: code, resultEvent: ev });
const started = code !== 127 && !(code === 3 && !ev);
check(started, def.login?.command ? "CLI is installed and logged in" : "CLI is installed", started ? "" : log.trim().split("\n").at(-1));
if (started) {
  const why = timedOut ? `no end after ${timeoutMs / 1000}s (waiting for an approval, or for input?)`
    : knownFailure({ agentExit: code, resultEvent: ev, hasResultLine: Boolean(d.result), def }) ?? `exit ${code}`;
  check(code === 0 && !timedOut, "run ended by itself, exit 0", why);
  check(d.status === "Done", "final RESULT: line was read", d.status === "Done" ? "" : `${d.status}: ${d.why}`);
  const [seen, colour] = read(path.join(repo, "aiq-check.out")).split("\n");
  check(seen === nonce, "agent can run a command and write files", seen === nonce ? "" : "aiq-check.sh did not run");
  if (seen === nonce) check(!colour, "tool shell doesn't force colour (gh's JSON stays parseable)", colour ? "CLICOLOR_FORCE, FORCE_COLOR or GH_FORCE_TTY is set" : "");
  const kept = log + ["transcript.jsonl", "result.json", "stderr.log"].map((f) => read(path.join(out, f))).join("\n");
  const bytes = [...Buffer.from(fake)];
  // Whole, or in a shape the redactor can't see into: byte arrays, base64.
  const leak = kept.includes(fake) ? "as is"
    : [",", ", ", " "].some((s) => kept.includes(bytes.join(s))) ? "as a list of bytes"
      : kept.includes(Buffer.from(fake).toString("base64").slice(0, 48)) ? "in base64" : "";
  check(!leak, "secrets in command output are redacted",
    leak ? `the planted token is in the log or transcript ${leak}` : kept.includes("[REDACTED:") ? "" : "this agent's output doesn't include command output");
}
fs.rmSync(dir, { recursive: true, force: true });
report();

function report() {
  const failed = checks.filter((c) => !c.ok).length;
  const text = checks.map((c) => `${c.ok ? "✓" : "✗"} ${c.name}${c.detail && (!c.ok || c.name.startsWith("secrets")) ? `: ${c.detail}` : ""}`).join("\n");
  const verdict = failed ? `${agent}: ${failed} of ${checks.length} checks failed` : `${agent}: ready (${checks.length} checks passed)`;
  console.log(`\n${text}\n${verdict}`);
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `## Agent test\n\n\`\`\`\`text\n${text}\n${verdict}\n\`\`\`\`\n`);
  process.exit(failed ? 1 : 0);
}
