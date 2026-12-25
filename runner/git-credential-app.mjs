#!/usr/bin/env node
// git credential helper: answers `get` with a fresh GitHub App installation token, minted per call.
// Installed by `runner/install-runner.sh --user <name> --auth app` (hardened mode, docs/runner-setup.md).
//
//   git-credential-app.mjs get     reads the credential request on stdin (protocol, host, path)
//   git-credential-app.mjs token OWNER[/REPO]   prints only a token (used by the gh wrapper)
//
// Environment:
//   AIQ_APP_DIR      REQUIRED. Directory with `app-id`, `private-key.pem` and, optionally,
//                    `installation-id`. Never derived from $HOME: actions/checkout runs git with HOME
//                    set to a temp dir, and with the job token's extraheader cleared this helper is
//                    the only credential checkout has.
//   AIQ_GIT_HOST     Host (with port, if any) the helper answers for. Default github.com.
//   AIQ_GITHUB_API   REST API base. Default https://api.github.com.
//
// With useHttpPath the token is scoped to the one repo in the request path. Without a path it is
// the installation of the owner named by `installation-id`. Nothing secret is written to stderr;
// on any error the helper prints no credential, so git goes on to its next helper or fails.
import { createSign } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const API = (process.env.AIQ_GITHUB_API || "https://api.github.com").replace(/\/+$/, "");
const HOST = process.env.AIQ_GIT_HOST || "github.com";

const fail = (msg) => {
  process.stderr.write(`git-credential-app: ${msg}\n`);
  process.exit(1);
};

const b64url = (buf) => Buffer.from(buf).toString("base64url");

export function appJwt(appId, keyPem, now = Math.floor(Date.now() / 1000)) {
  const head = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const body = b64url(JSON.stringify({ iat: now - 60, exp: now + 540, iss: String(appId) }));
  const sig = createSign("RSA-SHA256").update(`${head}.${body}`).sign(keyPem);
  return `${head}.${body}.${b64url(sig)}`;
}

async function api(method, url, jwt, body) {
  const res = await fetch(`${API}${url}`, {
    method,
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${jwt}`,
      "User-Agent": "ai-queue-credential-helper",
      "X-GitHub-Api-Version": "2022-11-28",
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(20000),
  });
  const text = await res.text();
  let json = {};
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, json };
}

function readAppDir() {
  const dir = process.env.AIQ_APP_DIR;
  if (!dir) fail("AIQ_APP_DIR is not set (the helper never looks in $HOME)");
  const read = (f) => fs.readFileSync(path.join(dir, f), "utf8").trim();
  let appId, key;
  try {
    appId = read("app-id");
    key = fs.readFileSync(path.join(dir, "private-key.pem"), "utf8");
  } catch (e) {
    fail(`can't read the App config in AIQ_APP_DIR (${e.code || e.message})`);
  }
  if (!/^\d+$/.test(appId)) fail("app-id must be a number");
  let installation = "";
  try { installation = read("installation-id"); } catch { /* optional */ }
  return { appId, key, installation };
}

/** owner/repo from a credential path like "owner/repo.git" or "owner/repo/info/refs". */
export function parsePath(p = "") {
  const parts = p.replace(/^\/+/, "").split("/").filter(Boolean);
  const owner = parts[0] || "";
  const repo = (parts[1] || "").replace(/\.git$/, "");
  const ok = (s) => /^[A-Za-z0-9_.-]+$/.test(s);
  return { owner: ok(owner) ? owner : "", repo: ok(repo) ? repo : "" };
}

export async function mint({ owner, repo }) {
  const { appId, key, installation } = readAppDir();
  const jwt = appJwt(appId, key);
  let id = "";
  if (owner && repo) {
    const r = await api("GET", `/repos/${owner}/${repo}/installation`, jwt);
    if (r.status !== 200) fail(`the App is not installed on ${owner}/${repo} (HTTP ${r.status})`);
    id = String(r.json.id);
  } else if (owner) {
    for (const kind of ["users", "orgs"]) {
      const r = await api("GET", `/${kind}/${owner}/installation`, jwt);
      if (r.status === 200) { id = String(r.json.id); break; }
    }
    if (!id) fail(`the App is not installed for ${owner}`);
  } else if (installation) {
    id = installation;
  } else {
    fail("no repo in the request (set credential.useHttpPath) and no installation-id file");
  }
  if (!/^\d+$/.test(id)) fail("bad installation id");
  const r = await api("POST", `/app/installations/${id}/access_tokens`, jwt, repo ? { repositories: [repo] } : {});
  if (r.status !== 201 || typeof r.json.token !== "string") fail(`token request failed (HTTP ${r.status})`);
  return r.json.token;
}

async function readStdin() {
  let s = "";
  for await (const c of process.stdin) s += c;
  const kv = {};
  for (const line of s.split("\n")) {
    const i = line.indexOf("=");
    if (i > 0) kv[line.slice(0, i)] = line.slice(i + 1).trim();
  }
  return kv;
}

async function main() {
  const op = process.argv[2];
  if (op === "token") {
    const target = parsePath(process.argv[3] || "");
    if (!target.owner) fail("usage: token OWNER[/REPO]");
    process.stdout.write(`${await mint(target)}\n`);
    return;
  }
  if (op !== "get") {
    // store / erase: nothing is kept, so nothing to do.
    for await (const _ of process.stdin) { /* drain */ }
    return;
  }
  const req = await readStdin();
  if (req.protocol !== "https" && req.protocol !== "http") return;
  if ((req.host || "").toLowerCase() !== HOST.toLowerCase()) return;
  const token = await mint(parsePath(req.path));
  process.stdout.write(`username=x-access-token\npassword=${token}\n`);
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(new URL(import.meta.url).pathname)) {
  main().catch((e) => fail(e.name === "TimeoutError" ? "GitHub API timed out" : e.message));
}
