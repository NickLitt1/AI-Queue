#!/usr/bin/env node
// Keeps the GitHub App keys off the machines that run agents. It runs on the control host, holds the
// keys, and gives a job 1-hour tokens for that job's repo (docs/token-broker.md).
//
//   token-broker.mjs --config /etc/aiq-broker/config.json [--check]
//
// Two doors:
//   the unix socket `socket`   POST /grant, POST /revoke: only the control runner can open it (file mode)
//   the address `listen`       POST /token {ticket, repo?, permissions?} -> {token, login, repo, permissions}, GET /health: for agents
// A ticket is made per job by the control runner, names one repo, and ends with the job. Only its hash
// is kept. Each token is minted by runner/git-credential-app.mjs, which refuses one that GitHub
// made wider than asked.
// --check: read the config and the keys' files, then exit.
// AIQ_GITHUB_API: REST API base (tests).
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Grants, parseConfig } from "../lib/token-broker.mjs";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const arg = (n) => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : undefined; };
const log = (m) => console.log(`token-broker: ${String(m).replace(/[\r\n]+/g, " ")}`);

let cfg;
try {
  cfg = parseConfig(JSON.parse(fs.readFileSync(arg("--config") ?? "", "utf8")));
  for (const a of cfg.apps) for (const f of ["app-id", "private-key.pem"]) fs.accessSync(path.join(a.dir, f), fs.constants.R_OK);
  if (cfg.boardTokenFile) fs.accessSync(cfg.boardTokenFile, fs.constants.R_OK);
} catch (e) {
  console.error(`token-broker: ${e.message}`);
  process.exit(1);
}
if (process.argv.includes("--check")) {
  log(`config ok: ${cfg.repos.size} repos, ${cfg.apps.length} Apps`);
  process.exit(0);
}

let list = [];
try { list = JSON.parse(fs.readFileSync(cfg.state, "utf8")); } catch (e) { if (e.code !== "ENOENT") log(`starting with no tickets: ${e.message}`); }
const grants = new Grants(cfg, {
  list: Array.isArray(list) ? list : [],
  save: (l) => {
    fs.writeFileSync(`${cfg.state}.new`, JSON.stringify(l), { mode: 0o600 });
    fs.renameSync(`${cfg.state}.new`, cfg.state);
  },
});

const PASS_ENV = ["PATH", "HOME", "AIQ_GITHUB_API", "NODE_EXTRA_CA_CERTS"];
const childEnv = (extra) => ({ ...Object.fromEntries(PASS_ENV.filter((k) => process.env[k]).map((k) => [k, process.env[k]])), ...extra });

function run(args, env, ms) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, args, { env, stdio: ["ignore", "pipe", "pipe"], timeout: ms });
    let out = "", err = "";
    p.stdout.on("data", (c) => (out += c));
    p.stderr.on("data", (c) => (err += c));
    p.on("error", (e) => resolve({ code: 1, out: "", err: e.message }));
    p.on("close", (code) => resolve({ code, out, err }));
  });
}

async function mint({ app, repo, permissions }) {
  const r = await run([path.join(root, "runner/git-credential-app.mjs"), "token", repo], childEnv({
    AIQ_APP_DIR: app.dir,
    AIQ_ALLOWED_REPOS: repo,
    AIQ_GH_TOKEN_PERMISSIONS: JSON.stringify(permissions),
    // The config file is where the owner allowed it.
    ...(permissions.workflows ? { AIQ_ALLOW_WORKFLOWS_PERMISSION: "1" } : {}),
  }), 45e3);
  const token = r.out.trim();
  if (r.code !== 0 || !token) throw Object.assign(new Error(r.err.trim().slice(0, 300) || "no token"), { status: 502 });
  return token;
}

/** The job has begun: its item goes to Running. The agent's host has no board token. */
async function boardRunning(grant) {
  const b = grant.board;
  if (!b || !cfg.boardTokenFile || !grants.live(grant)) return;
  const r = await run([path.join(root, "bin/board.mjs"), "--owner", b.owner, "--project", b.number, "--url", b.url, "--field", b.field, "--value", "Running"],
    childEnv({ GH_TOKEN: fs.readFileSync(cfg.boardTokenFile, "utf8").trim() }), 120e3);
  if (r.code !== 0) log(`board: Running failed for ${b.url}: ${r.err.slice(0, 300)}`);
}

const body = (req) => new Promise((resolve, reject) => {
  let s = "";
  req.on("data", (c) => { s += c; if (s.length > 8192) { reject(new Error("request too large")); req.destroy(); } });
  req.on("end", () => { try { resolve(JSON.parse(s || "{}") ?? {}); } catch { reject(new Error("bad JSON")); } });
  req.on("error", reject);
});

const serve = (routes) => http.createServer(async (req, res) => {
  const send = (code, obj) => { res.writeHead(code, { "Content-Type": "application/json", "Cache-Control": "no-store" }); res.end(JSON.stringify(obj)); };
  const h = routes[`${req.method} ${req.url}`];
  if (!h) return send(404, { error: "not found" });
  try { send(200, await h(req.method === "POST" ? await body(req) : {})); } catch (e) {
    log(`${req.url}: ${e.message}`);
    send(e.status ?? 403, { error: e.message });
  }
});

const agents = serve({
  "GET /health": () => ({ ok: true }),
  "POST /token": async ({ ticket, repo, permissions }) => {
    const u = grants.use(ticket, repo, permissions);
    const token = await mint(u);
    if (u.started) boardRunning(u.grant).catch((e) => log(`board: ${e.message}`));
    log(`token for ${u.repo} (${u.grant.mode})`);
    return { token, login: u.app.login, repo: u.repo, permissions: u.permissions };
  },
});
const control = serve({
  "POST /grant": (g) => { const t = grants.issue(g); log(`ticket for ${g.repo}${g.review ? " (review)" : ""}`); return t; },
  "POST /revoke": ({ ticket }) => grants.revoke(ticket),
});
for (const s of [agents, control]) s.on("error", (e) => { console.error(`token-broker: ${e.message}`); process.exit(1); });

fs.rmSync(cfg.socket, { force: true });
process.umask(0o117); // the socket: this user and its group, nobody else
control.listen(cfg.socket, () => {
  process.umask(0o077);
  agents.listen(cfg.port, cfg.host, () => log(`listening on ${cfg.host}:${agents.address().port}`));
});
for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, () => process.exit(0));
