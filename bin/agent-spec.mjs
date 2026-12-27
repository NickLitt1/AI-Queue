#!/usr/bin/env node
// Answers "how does this job's agent run?" from the agent files (lib/agents.mjs).
//
//   agent-spec.mjs --resolve   checks the agent and model, writes step outputs agent, model (and
//                              error, when they are no good) to $GITHUB_OUTPUT
//   agent-spec.mjs --launch    for run-agent.sh: checks the CLI is on PATH and logged in, then prints
//                              NUL-separated records: agent= model= output= prompt= plain= env=K=V arg=A
//   agent-spec.mjs --list      the known agents
//
// Reads AIQ_AGENT, AIQ_MODEL, AIQ_AGENTS_DIR (the control repo's agents/), and for --launch
// AIQ_PROMPT_FILE, AIQ_MCP, AIQ_SKILLS, AIQ_RESUME.
// Exit: 0 ok; 2 bad agent, model or file; 3 not logged in; 127 the CLI isn't on PATH.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { launchSpec, listAgents, resolveAgent } from "../lib/agents.mjs";

const e = process.env;
const mode = process.argv[2];
const userDir = e.AIQ_AGENTS_DIR || undefined;
const oneLine = (s) => String(s).replace(/[\r\n]+/g, " ");
const output = (kv) => {
  if (e.GITHUB_OUTPUT) fs.appendFileSync(e.GITHUB_OUTPUT, Object.entries(kv).map(([k, v]) => `${k}=${oneLine(v)}\n`).join(""));
};
function die(code, title, msg) {
  console.error(`::error title=${oneLine(title)}::${oneLine(msg)}`);
  output({ error: code === 2 ? msg : `${title}. ${msg}` });
  process.exit(code);
}
const onPath = (cmd) =>
  (cmd.includes("/") ? [cmd] : (e.PATH ?? "").split(":").map((d) => path.join(d || ".", cmd))).some((f) => {
    try {
      fs.accessSync(f, fs.constants.X_OK);
      return fs.statSync(f).isFile();
    } catch {
      return false;
    }
  });

if (mode === "--list") {
  console.log(listAgents(userDir).join("\n"));
  process.exit(0);
}
if (mode !== "--resolve" && mode !== "--launch") {
  console.error("usage: agent-spec.mjs --resolve | --launch | --list");
  process.exit(2);
}

let def, model, spec;
try {
  ({ def, model } = resolveAgent({ agent: e.AIQ_AGENT, model: e.AIQ_MODEL, userDir }));
  if (mode === "--launch") {
    spec = launchSpec(def, { model, promptFile: e.AIQ_PROMPT_FILE, mcp: e.AIQ_MCP === "1", skills: e.AIQ_SKILLS === "1", resume: e.AIQ_RESUME });
  }
} catch (err) {
  die(2, "Bad agent or model", err.message);
}
if (mode === "--resolve") {
  output({ agent: def.name, model });
  console.log(`agent ${def.name}, model ${model || "(the CLI's default)"}`);
  process.exit(0);
}

const cli = def.command[0];
if (!onPath(cli)) {
  console.error(`PATH: ${e.PATH}`);
  die(127, `${def.label} is not installed on ${os.hostname()}`, `${cli} is not on this runner's PATH (install-runner.sh --path-prepend).`);
}

// Fail before the run when this host can't log in: some CLIs otherwise end in a 0-second "success".
const login = def.login ?? {};
if (login.command && !(login.envAny ?? []).some((k) => e[k])) {
  const [cmd, ...args] = login.command;
  const r = spawnSync(cmd, args, { encoding: "utf8", timeout: 60_000, stdio: ["ignore", "pipe", "pipe"], env: { ...e, ...spec.env } });
  // Its output is never printed: it can name the account.
  const ok = login.match ? new RegExp(login.match, "i").test(`${r.stdout}\n${r.stderr}`) : r.status === 0;
  if (!ok) die(3, `${def.label} is not logged in on ${os.hostname()}`, `As the runner's user: ${login.fix ?? `log in to ${cli}`}, then restart the runner.`);
}

const rec = [
  `agent=${def.name}`, `model=${model}`, `output=${def.output}`, `prompt=${def.prompt}`, `plain=${def.plainToolShells === false ? 0 : 1}`,
  `mcp=${e.AIQ_MCP === "1" ? "on" : def.noMcp ? "off" : "as configured on the host"}`,
  ...Object.entries(spec.env).map(([k, v]) => `env=${k}=${v}`),
  ...spec.argv.map((a) => `arg=${a}`),
];
process.stdout.write(rec.map((r) => r + "\0").join(""));
