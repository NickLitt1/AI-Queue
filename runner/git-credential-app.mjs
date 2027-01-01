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
//   AIQ_ALLOWED_REPOS  REQUIRED. The repos a job may get a token for, "owner/repo,owner/repo:read".
//                    Written into the job env by the installer (--repo and --serve). A ":read" entry
//                    caps every permission at read. Matching ignores case.
//   AIQ_TARGET_REPO  (or TARGET_REPO) The job's target repo, set by the workflow: allowed too.
//   AIQ_TOKEN_PERMISSIONS     Permissions asked for on git tokens, JSON ({"contents":"write"}) or
//                    "contents=write,metadata=read". Default contents=write,metadata=read.
//   AIQ_GH_TOKEN_PERMISSIONS  Same, for `token` (the gh wrapper). Default contents=write,
//                    metadata=read, pull_requests=write, issues=write.
//   AIQ_ALLOW_WORKFLOWS_PERMISSION=1  Opt-in needed before any token may carry `workflows`.
//   AIQ_ALLOW_INSTALLATION_WIDE=1     Opt-in needed for an owner-only or path-less request (a token
//                    for every repo in the installation). Off by default: such requests are refused.
//
// On a job that has a token broker (docs/token-broker.md) this host has no App key: the helper asks the
// broker instead, and the broker decides the repo and the permissions. Nothing above then applies.
//   AIQ_BROKER_URL     Where the broker listens, set by the workflow with the next one.
//   AIQ_BROKER_TICKET  The job's ticket. Set: always the broker, never a key that is still here.
//
// Every token request names its permissions, so a token never carries everything the App has. The
// response is checked: if GitHub grants more than was asked for (another permission, a higher
// level, another repo), the helper refuses and prints no credential. Nothing secret is written to
// stderr; on any error the helper prints no credential, so git goes on to its next helper or fails.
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

export const GIT_PERMISSIONS = Object.freeze({ contents: "write", metadata: "read" });
export const GH_PERMISSIONS = Object.freeze({ ...GIT_PERMISSIONS, pull_requests: "write", issues: "write" });
const LEVEL = { read: 1, write: 2, admin: 3 };

/** A permissions object from JSON or "key=level,key=level"; throws on anything else. */
export function parsePermissions(text) {
  const t = String(text || "").trim();
  let obj;
  if (t.startsWith("{")) {
    try { obj = JSON.parse(t); } catch { throw new Error("permissions: bad JSON"); }
  } else {
    obj = {};
    for (const part of t.split(/[,\s]+/).filter(Boolean)) {
      const [k, v, extra] = part.split("=");
      if (extra !== undefined || !v) throw new Error(`permissions: bad entry ${part}`);
      obj[k] = v;
    }
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj) || !Object.keys(obj).length) throw new Error("permissions: empty");
  for (const [k, v] of Object.entries(obj)) {
    if (!/^[a-z_]+$/.test(k) || !LEVEL[v]) throw new Error(`permissions: bad entry ${k}`);
  }
  return obj;
}

/** The permissions to ask for: the default or the override, capped at read for a read-only repo. */
export function requestedPermissions(kind, { readOnly = false, env = process.env } = {}) {
  const override = kind === "gh" ? env.AIQ_GH_TOKEN_PERMISSIONS : env.AIQ_TOKEN_PERMISSIONS;
  const perms = override ? parsePermissions(override) : { ...(kind === "gh" ? GH_PERMISSIONS : GIT_PERMISSIONS) };
  if ("workflows" in perms && env.AIQ_ALLOW_WORKFLOWS_PERMISSION !== "1") {
    throw new Error("refusing a token with the workflows permission (set AIQ_ALLOW_WORKFLOWS_PERMISSION=1 to allow it)");
  }
  if (readOnly) for (const k of Object.keys(perms)) perms[k] = "read";
  return perms;
}

/** Why GitHub's grant is wider than the request, or "" when it is not. */
export function overGrant(requested, granted, repos) {
  if (!granted.permissions || typeof granted.permissions !== "object") return "the response lists no permissions";
  for (const [k, v] of Object.entries(granted.permissions)) {
    if (!requested[k]) return `GitHub granted ${k}=${v}, which was not asked for`;
    if ((LEVEL[v] || 99) > LEVEL[requested[k]]) return `GitHub granted ${k}=${v}, more than ${requested[k]}`;
  }
  if (repos) {
    if (!Array.isArray(granted.repositories)) return "the response does not list the token's repos";
    const want = new Set(repos.map((r) => r.toLowerCase()));
    for (const r of granted.repositories) {
      const name = String(r?.name || "").toLowerCase();
      if (!want.has(name)) return `GitHub scoped the token to another repo (${name || "?"})`;
    }
  } else if (granted.repository_selection === "all" && process.env.AIQ_ALLOW_INSTALLATION_WIDE !== "1") {
    return "the token covers every repo in the installation";
  }
  return "";
}

/** The allowlist: AIQ_ALLOWED_REPOS plus the job's target repo. Map of lower-case owner/repo -> {readOnly}. */
export function allowedRepos(env = process.env) {
  const map = new Map();
  for (const entry of String(env.AIQ_ALLOWED_REPOS || "").split(/[,\s]+/).filter(Boolean)) {
    const m = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)(:read)?$/.exec(entry);
    if (!m) continue;
    const key = m[1].toLowerCase();
    const readOnly = Boolean(m[2]) && map.get(key)?.readOnly !== false;
    map.set(key, { readOnly });
  }
  const target = env.AIQ_TARGET_REPO || env.TARGET_REPO || "";
  if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(target)) map.set(target.toLowerCase(), { readOnly: false });
  return map;
}

/** A token from the broker: { token, login, repo }. Throws with the broker's reason. */
export async function brokerToken({ url, ticket, repo = "" }) {
  if (!/^https?:\/\/[^\s]+$/.test(url || "")) throw new Error("AIQ_BROKER_URL is not set");
  const res = await fetch(`${url.replace(/\/+$/, "")}/token`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ticket, repo }),
    redirect: "error",
    signal: AbortSignal.timeout(60000),
  }).catch((e) => { throw new Error(`can't reach it (${e.cause?.code || e.name})`); });
  const json = await res.json().catch(() => ({}));
  if (res.status !== 200 || !/^[A-Za-z0-9_.-]+$/.test(json.token || "")) throw new Error(json.error || `HTTP ${res.status}`);
  return json;
}

/** From the broker when the job has a ticket, else from the App key on this host. */
async function getToken(target, kind) {
  if (!process.env.AIQ_BROKER_TICKET) return mint(target, kind);
  if (!target.owner || !target.repo) fail("no repo in the request (set credential.useHttpPath)");
  try {
    const r = await brokerToken({ url: process.env.AIQ_BROKER_URL, ticket: process.env.AIQ_BROKER_TICKET, repo: `${target.owner}/${target.repo}` });
    return r.token;
  } catch (e) { return fail(`token broker: ${e.message}`); }
}

export async function mint({ owner, repo }, kind = "git") {
  let readOnly = false;
  const wide = !(owner && repo);
  if (wide) {
    if (process.env.AIQ_ALLOW_INSTALLATION_WIDE !== "1") {
      fail(owner
        ? `refusing an owner-wide token for ${owner} (name a repo; AIQ_ALLOW_INSTALLATION_WIDE=1 to allow)`
        : "no repo in the request (set credential.useHttpPath); installation-wide tokens are off");
    }
  } else {
    const allowed = allowedRepos();
    if (!allowed.size) fail("AIQ_ALLOWED_REPOS is not set: no repo may get a token");
    const hit = allowed.get(`${owner}/${repo}`.toLowerCase());
    if (!hit) fail(`${owner}/${repo} is not in AIQ_ALLOWED_REPOS`);
    readOnly = hit.readOnly;
  }
  let permissions;
  try { permissions = requestedPermissions(kind, { readOnly }); } catch (e) { fail(e.message); }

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
  const repos = repo ? [repo] : null;
  const r = await api("POST", `/app/installations/${id}/access_tokens`, jwt, { ...(repos ? { repositories: repos } : {}), permissions });
  if (r.status !== 201 || typeof r.json.token !== "string") fail(`token request failed (HTTP ${r.status})`);
  const why = overGrant(permissions, r.json, repos);
  if (why) fail(`refusing the token: ${why}`);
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
    process.stdout.write(`${await getToken(target, "gh")}\n`);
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
  const token = await getToken(parsePath(req.path), "git");
  process.stdout.write(`username=x-access-token\npassword=${token}\n`);
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(new URL(import.meta.url).pathname)) {
  main().catch((e) => fail(e.name === "TimeoutError" ? "GitHub API timed out" : e.message));
}
