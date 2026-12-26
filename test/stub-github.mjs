#!/usr/bin/env node
// A local stand-in for github.com + api.github.com, for the hardened-runner tests and the
// from-scratch CI job. No network, no secrets.
//
//   node test/stub-github.mjs --repos DIR --public-key PEM --app-id N [--port 0] [--port-file F]
//
// API, under /api:
//   GET  /api/repos/:o/:r/installation        App JWT (RS256, checked against --public-key) -> {id: 1}
//                                             when DIR/:o/:r.git exists, else 404
//   GET  /api/users/:o/installation           same, when DIR/:o exists
//   POST /api/app/installations/1/access_tokens  App JWT -> a fresh token, scoped to body.repositories,
//                                             with body.permissions (or every App permission when
//                                             none are named, as GitHub does). The response lists
//                                             both, like GitHub's. Each request body is kept.
//   POST /api/_overgrant                      body {permissions, repositories}: the next grants add
//                                             these (simulates GitHub granting more than asked); {} clears
//   GET  /api/rate_limit                      200 for a live token, 401 otherwise
//   POST /api/_expire                         every token issued so far stops working (tests)
// Git smart HTTP for DIR/:o/:r.git through `git http-backend`. Needs Basic auth with a live token
// whose scope covers the repo (401 + WWW-Authenticate otherwise). A request that carries the
// "stale checkout token" (base64 of x-access-token:stale-checkout-token, what the tests plant as
// an extraheader) gets 403, which git does not retry: the long-job fix must keep it from being sent.
import http from "node:http";
import { spawn } from "node:child_process";
import { createVerify, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const STALE = "stale-checkout-token";
export const STALE_B64 = Buffer.from(`x-access-token:${STALE}`).toString("base64");

export function startStub({ repos, publicKey, appId, port = 0 }) {
  const tokens = new Map(); // token -> { repos: [names] | null, permissions, live: bool }
  const log = [];
  const tokenRequests = []; // the body of every access_tokens request
  // What the stub App "has" (granted when a request names no permissions, as GitHub does).
  const APP_PERMISSIONS = { contents: "write", metadata: "read", pull_requests: "write", issues: "write", workflows: "write", administration: "write" };
  let extra = {};

  const verifyJwt = (auth = "") => {
    const m = /^Bearer (.+)$/.exec(auth);
    if (!m) return false;
    const [h, b, s] = m[1].split(".");
    if (!s) return false;
    const ok = createVerify("RSA-SHA256").update(`${h}.${b}`).verify(publicKey, Buffer.from(s, "base64url"));
    if (!ok) return false;
    const claims = JSON.parse(Buffer.from(b, "base64url").toString());
    const now = Math.floor(Date.now() / 1000);
    return String(claims.iss) === String(appId) && claims.exp > now && claims.iat <= now + 5;
  };
  const live = (tok) => tokens.get(tok)?.live === true;
  const json = (res, code, obj) => {
    res.writeHead(code, { "Content-Type": "application/json" });
    res.end(JSON.stringify(obj));
  };
  const readBody = (req) =>
    new Promise((resolve) => {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => resolve(Buffer.concat(chunks)));
    });
  const safe = (s) => /^[A-Za-z0-9_.-]+$/.test(s) && !s.startsWith(".");

  async function handleApi(req, res, url) {
    const p = url.pathname.slice(4);
    let m;
    if (req.method === "GET" && p === "/rate_limit") {
      const tok = /^(?:token|Bearer) (.+)$/.exec(req.headers.authorization || "")?.[1];
      return json(res, live(tok) ? 200 : 401, live(tok) ? { resources: {} } : { message: "Bad credentials" });
    }
    if (req.method === "POST" && p === "/_expire") {
      for (const t of tokens.values()) t.live = false;
      return json(res, 200, {});
    }
    if (req.method === "POST" && p === "/_overgrant") {
      extra = JSON.parse((await readBody(req)).toString() || "{}");
      return json(res, 200, {});
    }
    if (!verifyJwt(req.headers.authorization)) return json(res, 401, { message: "A JSON web token could not be decoded" });
    if (req.method === "GET" && (m = /^\/repos\/([^/]+)\/([^/]+)\/installation$/.exec(p))) {
      const ok = safe(m[1]) && safe(m[2]) && fs.existsSync(path.join(repos, m[1], `${m[2]}.git`));
      return ok ? json(res, 200, { id: 1 }) : json(res, 404, { message: "Not Found" });
    }
    if (req.method === "GET" && (m = /^\/(users|orgs)\/([^/]+)\/installation$/.exec(p))) {
      const ok = safe(m[2]) && fs.existsSync(path.join(repos, m[2]));
      return ok ? json(res, 200, { id: 1 }) : json(res, 404, { message: "Not Found" });
    }
    if (req.method === "POST" && p === "/app/installations/1/access_tokens") {
      const body = JSON.parse((await readBody(req)).toString() || "{}");
      tokenRequests.push(body);
      const token = `ghs_stub${randomBytes(12).toString("hex")}`;
      const permissions = { ...(body.permissions || APP_PERMISSIONS), ...(extra.permissions || {}) };
      let repos = Array.isArray(body.repositories) ? [...body.repositories] : null;
      if (repos && extra.repositories) repos = [...repos, ...extra.repositories];
      tokens.set(token, { repos, permissions, live: true });
      return json(res, 201, {
        token, expires_at: new Date(Date.now() + 3600e3).toISOString(), permissions,
        repository_selection: repos ? "selected" : "all",
        ...(repos ? { repositories: repos.map((name) => ({ name })) } : {}),
      });
    }
    return json(res, 404, { message: "Not Found" });
  }

  async function handleGit(req, res, url) {
    const m = /^\/([^/]+)\/([^/]+?)\.git(\/.*)$/.exec(url.pathname);
    if (!m || !safe(m[1]) || !safe(m[2]) || !fs.existsSync(path.join(repos, m[1], `${m[2]}.git`))) {
      res.writeHead(404); return res.end();
    }
    const auths = [req.headers.authorization || "", ...(req.rawHeaders || [])].join("\n");
    if (auths.includes(STALE_B64) || auths.includes(STALE)) {
      log.push({ path: url.pathname, result: "stale" });
      res.writeHead(403); return res.end("stale job token sent\n");
    }
    const basic = /^Basic (.+)$/i.exec(req.headers.authorization || "")?.[1];
    const [, tok = ""] = basic ? Buffer.from(basic, "base64").toString().split(":") : [];
    const t = tokens.get(tok);
    if (!t || !t.live || (t.repos && !t.repos.includes(m[2]))) {
      log.push({ path: url.pathname, result: "401" });
      res.writeHead(401, { "WWW-Authenticate": 'Basic realm="stub"' }); return res.end();
    }
    log.push({ path: url.pathname, result: "ok" });
    const cgi = spawn("git", ["http-backend"], {
      env: {
        PATH: process.env.PATH,
        GIT_PROJECT_ROOT: repos,
        GIT_HTTP_EXPORT_ALL: "1",
        PATH_INFO: `/${m[1]}/${m[2]}.git${m[3]}`,
        REQUEST_METHOD: req.method,
        QUERY_STRING: url.search.slice(1),
        CONTENT_TYPE: req.headers["content-type"] || "",
        HTTP_CONTENT_ENCODING: req.headers["content-encoding"] || "",
        GIT_PROTOCOL: req.headers["git-protocol"] || "",
        REMOTE_USER: "x-access-token",
        REMOTE_ADDR: "127.0.0.1",
      },
    });
    req.pipe(cgi.stdin);
    let buf = Buffer.alloc(0), headersDone = false;
    cgi.stdout.on("data", (c) => {
      if (headersDone) return res.write(c);
      buf = Buffer.concat([buf, c]);
      const i = buf.indexOf("\r\n\r\n");
      if (i < 0) return;
      headersDone = true;
      let status = 200;
      const headers = {};
      for (const line of buf.subarray(0, i).toString().split("\r\n")) {
        const j = line.indexOf(":");
        const k = line.slice(0, j).trim(), v = line.slice(j + 1).trim();
        if (k.toLowerCase() === "status") status = parseInt(v, 10);
        else headers[k] = v;
      }
      res.writeHead(status, headers);
      res.write(buf.subarray(i + 4));
    });
    cgi.on("close", () => res.end());
  }

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://stub");
    const h = url.pathname.startsWith("/api/") ? handleApi : handleGit;
    h(req, res, url).catch(() => { try { res.writeHead(500); res.end(); } catch { /* sent */ } });
  });
  return new Promise((resolve) => {
    server.listen(port, "127.0.0.1", () => resolve({ server, port: server.address().port, tokens, log, tokenRequests }));
  });
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(new URL(import.meta.url).pathname)) {
  const arg = (n, d) => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : d; };
  const { port } = await startStub({
    repos: path.resolve(arg("--repos")),
    publicKey: fs.readFileSync(arg("--public-key"), "utf8"),
    appId: arg("--app-id"),
    port: Number(arg("--port", "0")),
  });
  if (arg("--port-file")) fs.writeFileSync(arg("--port-file"), `${port}\n`);
  console.log(`stub-github listening on 127.0.0.1:${port}`);
}
