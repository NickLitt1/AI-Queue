#!/usr/bin/env node
// A job step: gets the job's first tokens from the token broker (docs/token-broker.md). Later ones come
// through the runner's credential helper, which asks the same broker.
//
//   broker-token.mjs        $AIQ_BROKER_URL, $AIQ_BROKER_TICKET, optional $POST_TICKET (reviews)
//   broker-token.mjs --install
//                           for the steps after it: git and gh get a new token from the broker when they need
//                           one, on any runner. Uses this checkout's own scripts; writes $GITHUB_ENV, $GITHUB_PATH
//
// Outputs (to $GITHUB_OUTPUT): token, login, post_token; on failure error=<why> (finish.mjs shows it).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { brokerToken } from "../runner/git-credential-app.mjs";

const output = (o) => { if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, Object.entries(o).map(([k, v]) => `${k}=${v}\n`).join("")); };

if (process.argv.includes("--install")) {
  install();
  process.exit(0);
}

const { AIQ_BROKER_URL: url, AIQ_BROKER_TICKET: ticket, POST_TICKET: post } = process.env;
for (const t of [ticket, post]) if (t) console.log(`::add-mask::${t}`);
try {
  if (!ticket) throw new Error("this job got no ticket (see the Board: Ready job)");
  const main = await brokerToken({ url, ticket });
  console.log(`::add-mask::${main.token}`);
  const second = post ? await brokerToken({ url, ticket: post }) : null;
  if (second) console.log(`::add-mask::${second.token}`);
  output({ token: main.token, login: main.login, post_token: second?.token ?? "" });
  console.log(`broker-token: got a 1-hour token for ${main.repo} as ${main.login}`);
} catch (e) {
  const why = `no token from the token broker: ${String(e.message).replace(/[\r\n]+/g, " ")}`;
  console.log(`::error title=Token broker::${why}`);
  output({ error: why });
  process.exit(1);
}

function install() {
  const runner = path.join(path.dirname(path.dirname(fileURLToPath(import.meta.url))), "runner");
  const dir = path.join(process.env.RUNNER_TEMP, "aiq-broker");
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(path.join(dir, "bin"), { recursive: true });
  const q = (s) => `'${s.replace(/'/g, "'\\''")}'`;
  const helper = path.join(dir, "git-credential");
  fs.writeFileSync(helper, `#!/bin/sh\nexec ${q(process.execPath)} ${q(path.join(runner, "git-credential-app.mjs"))} "$@"\n`, { mode: 0o755 });
  fs.copyFileSync(path.join(runner, "gh-wrapper.sh"), path.join(dir, "bin/gh"));
  fs.chmodSync(path.join(dir, "bin/gh"), 0o755);
  // As install-runner-hardened.sh sets them: drop other helpers, ask this one, and don't send the token
  // actions/checkout saved, which stops working after an hour. Added after any the host already has.
  const base = process.env.GITHUB_SERVER_URL || "https://github.com";
  const entries = [[`credential.${base}.helper`, ""], [`credential.${base}.helper`, q(helper).replace(/^'/, "!'")],
    [`credential.${base}.useHttpPath`, "true"], [`http.${base}/.extraheader`, ""]];
  const n = Number(process.env.GIT_CONFIG_COUNT) || 0;
  const env = { AIQ_CREDENTIAL_HELPER: helper, AIQ_GIT_HOST: new URL(base).host, GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_COUNT: n + entries.length };
  entries.forEach(([k, v], i) => { env[`GIT_CONFIG_KEY_${n + i}`] = k; env[`GIT_CONFIG_VALUE_${n + i}`] = v; });
  fs.appendFileSync(process.env.GITHUB_ENV, Object.entries(env).map(([k, v]) => `${k}=${v}\n`).join(""));
  fs.appendFileSync(process.env.GITHUB_PATH, `${path.join(dir, "bin")}\n`);
  console.log("broker-token: git and gh get new tokens from the broker in this job");
}
