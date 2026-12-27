// Hardened runner mode (#54): the App credential helper, the job git env the installer writes, and
// the gh wrapper, against test/stub-github.mjs. The root-only parts (user, unit, --check) run in
// the from-scratch CI workflow (runner/ci/runner-from-scratch.yml, to be moved to .github/workflows/).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startStub, STALE_B64 } from "./stub-github.mjs";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const helperJs = path.join(root, "runner/git-credential-app.mjs");
const wrapper = path.join(root, "runner/gh-wrapper.sh");
const installer = path.join(root, "runner/install-runner.sh");

let stub, tmp, appDir, prefix, base, api;

/** Async run (the stub lives in this process, so spawnSync would deadlock). */
function run(cmd, args, { env = {}, input = "", cwd } = {}) {
  return new Promise((resolve) => {
    const p = spawn(cmd, args, { env, cwd });
    let stdout = "", stderr = "";
    p.stdout.on("data", (c) => (stdout += c));
    p.stderr.on("data", (c) => (stderr += c));
    p.on("close", (code) => resolve({ code, stdout, stderr }));
    p.stdin.end(input);
  });
}

const baseEnv = () => ({
  PATH: process.env.PATH,
  HOME: tmp || os.tmpdir(),
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
  ...(base ? { AIQ_GITHUB_API: api, AIQ_GIT_HOST: new URL(base).host } : {}),
});

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aiq-hard-"));
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  appDir = path.join(tmp, "app");
  fs.mkdirSync(appDir, { mode: 0o700 });
  fs.writeFileSync(path.join(appDir, "app-id"), "4242\n");
  fs.writeFileSync(path.join(appDir, "private-key.pem"), privateKey.export({ type: "pkcs1", format: "pem" }), { mode: 0o600 });

  // "GitHub": acme/widgets with one commit; acme/other exists too (scope checks).
  const repos = path.join(tmp, "repos");
  const src = path.join(tmp, "src");
  fs.mkdirSync(src);
  const g = (cwd, ...a) => execFileSync("git", a, { cwd, env: { ...baseEnv(), GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
  g(src, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(src, "a.txt"), "a\n");
  g(src, "add", "a.txt");
  g(src, "commit", "-qm", "a");
  fs.mkdirSync(path.join(repos, "acme"), { recursive: true });
  g(tmp, "clone", "-q", "--bare", src, path.join(repos, "acme/widgets.git"));
  g(tmp, "clone", "-q", "--bare", src, path.join(repos, "acme/other.git"));

  stub = await startStub({ repos, publicKey: publicKey.export({ type: "spki", format: "pem" }), appId: "4242" });
  base = `http://127.0.0.1:${stub.port}`;
  api = `${base}/api`;

  // What the installer puts in PREFIX/bin: a shim running the helper with node.
  prefix = path.join(tmp, "prefix");
  fs.mkdirSync(path.join(prefix, "bin"), { recursive: true });
  fs.writeFileSync(path.join(prefix, "bin/aiq-git-credential-app"), `#!/bin/sh\nexec ${process.execPath} ${helperJs} "$@"\n`, { mode: 0o755 });
});

after(() => {
  stub?.server.close();
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
});

const ALLOW = "acme/widgets";
const helper = (input, env = {}) =>
  run(process.execPath, [helperJs, "get"], { env: { ...baseEnv(), AIQ_APP_DIR: appDir, AIQ_ALLOWED_REPOS: ALLOW, ...env }, input });
const tokenOp = (target, env = {}) =>
  run(process.execPath, [helperJs, "token", target], { env: { ...baseEnv(), AIQ_APP_DIR: appDir, AIQ_ALLOWED_REPOS: ALLOW, ...env } });
const getReq = (p) => `protocol=http\nhost=${new URL(base).host}\npath=${p}\n\n`;
const lastRequest = () => stub.tokenRequests.at(-1);

test("helper: get mints a repo-scoped installation token", async () => {
  const host = new URL(base).host;
  const r = await helper(`protocol=http\nhost=${host}\npath=acme/widgets.git\n\n`);
  assert.equal(r.code, 0, r.stderr);
  const tok = /^password=(.+)$/m.exec(r.stdout)?.[1];
  assert.match(r.stdout, /^username=x-access-token$/m);
  assert.ok(stub.tokens.get(tok)?.live, "a token the stub issued");
  assert.deepEqual(stub.tokens.get(tok).repos, ["widgets"]);
  assert.deepEqual(lastRequest(), { repositories: ["widgets"], permissions: { contents: "write", metadata: "read" } });
  assert.deepEqual(stub.tokens.get(tok).permissions, { contents: "write", metadata: "read" });
});

test("helper: token (the gh wrapper's call) asks for contents, metadata, pull_requests and issues only", async () => {
  const r = await tokenOp("acme/widgets");
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(lastRequest().permissions, { contents: "write", metadata: "read", pull_requests: "write", issues: "write" });
  assert.ok(!("workflows" in stub.tokens.get(r.stdout.trim()).permissions));
});

test("helper: AIQ_TOKEN_PERMISSIONS overrides; workflows needs an explicit opt-in", async () => {
  let r = await helper(getReq("acme/widgets.git"), { AIQ_TOKEN_PERMISSIONS: "contents=read,metadata=read" });
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(lastRequest().permissions, { contents: "read", metadata: "read" });
  const n = stub.tokenRequests.length;
  r = await helper(getReq("acme/widgets.git"), { AIQ_TOKEN_PERMISSIONS: '{"contents":"write","workflows":"write"}' });
  assert.notEqual(r.code, 0);
  assert.equal(r.stdout, "");
  assert.match(r.stderr, /workflows permission/);
  r = await tokenOp("acme/widgets", { AIQ_GH_TOKEN_PERMISSIONS: "workflows=write" });
  assert.equal(r.stdout, "");
  assert.equal(stub.tokenRequests.length, n, "nothing was asked of GitHub");
  r = await helper(getReq("acme/widgets.git"), { AIQ_TOKEN_PERMISSIONS: "contents=write,workflows=write", AIQ_ALLOW_WORKFLOWS_PERMISSION: "1" });
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(lastRequest().permissions, { contents: "write", workflows: "write" });
  r = await helper(getReq("acme/widgets.git"), { AIQ_TOKEN_PERMISSIONS: "contents=sudo" });
  assert.equal(r.stdout, "");
  assert.match(r.stderr, /bad entry/);
});

test("helper: refuses (prints no credential) when GitHub grants more than was asked for", async () => {
  const cases = [
    [{ permissions: { workflows: "write" } }, /workflows=write, which was not asked for/],
    [{ permissions: { metadata: "write" } }, /metadata=write, more than read/],
    [{ permissions: { contents: "admin" } }, /contents=admin, more than write/],
    [{ repositories: ["other"] }, /another repo \(other\)/],
  ];
  try {
    for (const [grant, why] of cases) {
      await fetch(`${api}/_overgrant`, { method: "POST", body: JSON.stringify(grant) });
      const r = await helper(getReq("acme/widgets.git"));
      assert.notEqual(r.code, 0, JSON.stringify(grant));
      assert.doesNotMatch(r.stdout, /password=/);
      assert.match(r.stderr, why);
      assert.ok(!r.stderr.includes("ghs_"), "no token in the message");
      const t = await tokenOp("acme/widgets");
      assert.equal(t.stdout, "");
    }
  } finally {
    await fetch(`${api}/_overgrant`, { method: "POST", body: "{}" });
  }
  assert.equal((await helper(getReq("acme/widgets.git"))).code, 0);
});

test("helper: only repos on AIQ_ALLOWED_REPOS (or the job's target repo) get a token", async () => {
  const n = stub.tokenRequests.length;
  // acme/other: the App is installed there, but it is not on the allowlist.
  let r = await helper(getReq("acme/other.git"));
  assert.equal(r.stdout, "");
  assert.match(r.stderr, /acme\/other is not in AIQ_ALLOWED_REPOS/);
  r = await tokenOp("acme/other");
  assert.equal(r.stdout, "");
  // No allowlist at all: nothing.
  r = await helper(getReq("acme/widgets.git"), { AIQ_ALLOWED_REPOS: "" });
  assert.equal(r.stdout, "");
  assert.match(r.stderr, /AIQ_ALLOWED_REPOS is not set/);
  // Owner-only and path-less (installation-wide) requests are refused by default.
  r = await tokenOp("acme");
  assert.equal(r.stdout, "");
  assert.match(r.stderr, /owner-wide token/);
  r = await helper(`protocol=http\nhost=${new URL(base).host}\n\n`);
  assert.equal(r.stdout, "");
  assert.match(r.stderr, /installation-wide tokens are off/);
  assert.equal(stub.tokenRequests.length, n, "nothing was asked of GitHub");

  // The job's target repo is allowed; matching ignores case.
  r = await helper(getReq("acme/other.git"), { AIQ_TARGET_REPO: "acme/other" });
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(lastRequest().repositories, ["other"]);
  r = await helper(getReq("acme/widgets.git"), { AIQ_ALLOWED_REPOS: "ACME/Widgets" });
  assert.equal(r.code, 0, r.stderr);
  // A ":read" entry caps every permission at read.
  r = await tokenOp("acme/other", { AIQ_ALLOWED_REPOS: "acme/widgets,acme/other:read" });
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(lastRequest().permissions, { contents: "read", metadata: "read", pull_requests: "read", issues: "read" });
  // Opt-in: an owner-wide token, still with named permissions.
  r = await tokenOp("acme", { AIQ_ALLOW_INSTALLATION_WIDE: "1" });
  assert.equal(r.code, 0, r.stderr);
  assert.equal(lastRequest().repositories, undefined);
  assert.ok(lastRequest().permissions.contents);
});

test("helper: never falls back to $HOME when AIQ_APP_DIR is unset", async () => {
  const home = path.join(tmp, "home");
  fs.mkdirSync(path.join(home, ".config/ai-queue"), { recursive: true });
  fs.cpSync(appDir, path.join(home, ".config/ai-queue/app"), { recursive: true });
  const env = { ...baseEnv(), HOME: home, AIQ_ALLOWED_REPOS: ALLOW };
  const r = await run(process.execPath, [helperJs, "get"], { env, input: `protocol=http\nhost=${new URL(base).host}\npath=acme/widgets.git\n\n` });
  assert.notEqual(r.code, 0);
  assert.doesNotMatch(r.stdout, /password=/);
  assert.match(r.stderr, /AIQ_APP_DIR is not set/);
});

test("helper: answers only for its host, only for get, and not for repos the App lacks", async () => {
  const host = new URL(base).host;
  assert.equal((await helper(`protocol=https\nhost=example.com\npath=acme/widgets.git\n\n`)).stdout, "");
  assert.equal((await run(process.execPath, [helperJs, "store"], { env: baseEnv(), input: "password=x\n" })).stdout, "");
  const r = await helper(`protocol=http\nhost=${host}\npath=acme/nope.git\n\n`, { AIQ_ALLOWED_REPOS: "acme/nope" });
  assert.equal(r.stdout, "");
  assert.match(r.stderr, /not installed on acme\/nope/);
});

test("helper: a bad key gets no token and prints no key material", async () => {
  const bad = path.join(tmp, "badapp");
  fs.mkdirSync(bad);
  fs.writeFileSync(path.join(bad, "app-id"), "4242\n");
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pem = privateKey.export({ type: "pkcs1", format: "pem" });
  fs.writeFileSync(path.join(bad, "private-key.pem"), pem);
  const r = await helper(`protocol=http\nhost=${new URL(base).host}\npath=acme/widgets.git\n\n`, { AIQ_APP_DIR: bad });
  assert.equal(r.stdout, "");
  assert.ok(!r.stderr.includes("PRIVATE KEY"));
});

/** The job env the installer writes, as an env object (installer --print-env, no root needed). */
async function jobEnv({ dropExtraheader = false } = {}) {
  const r = await run("bash", [installer, "--user", "aiq-test", "--auth", "app", "--name", "t1", "--print-env",
    "--repo", "acme/control", "--serve", "acme/widgets",
    "--prefix", prefix, "--home", path.join(tmp, "rhome"), "--git-base", base, "--api-base", api], { env: { PATH: process.env.PATH } });
  assert.equal(r.code, 0, r.stderr);
  const env = {};
  for (const line of r.stdout.split("\n")) {
    const m = /^([A-Z_0-9]+)=(.*)$/.exec(line);
    if (m) env[m[1]] = m[2];
  }
  if (dropExtraheader) {
    env.GIT_CONFIG_COUNT = "3";
    delete env.GIT_CONFIG_KEY_3;
    delete env.GIT_CONFIG_VALUE_3;
  }
  return env;
}

test("--print-env: helper and useHttpPath for the git base, then an empty extraheader, AIQ_APP_DIR set", async () => {
  const env = await jobEnv();
  assert.equal(env.GIT_CONFIG_COUNT, "4");
  assert.equal(env.GIT_CONFIG_KEY_0, `credential.${base}.helper`);
  assert.equal(env.GIT_CONFIG_VALUE_0, "");
  assert.equal(env.GIT_CONFIG_KEY_1, `credential.${base}.helper`);
  assert.equal(env.GIT_CONFIG_VALUE_1, path.join(prefix, "bin/aiq-git-credential-app"));
  assert.equal(env.GIT_CONFIG_KEY_2, `credential.${base}.useHttpPath`);
  assert.equal(env.GIT_CONFIG_KEY_3, `http.${base}/.extraheader`);
  assert.equal(env.GIT_CONFIG_VALUE_3, "");
  assert.equal(env.AIQ_APP_DIR, path.join(tmp, "rhome/app"));
  assert.ok(env.PATH.startsWith(path.join(prefix, "job-bin") + ":"));
  // Served repos in full; the control repo, not served, read-only.
  assert.equal(env.AIQ_ALLOWED_REPOS, "acme/widgets,acme/control:read");
});

/** A repo the way actions/checkout leaves it: a stale job-token extraheader in .git/config. */
function checkoutLikeRepo() {
  const d = fs.mkdtempSync(path.join(tmp, "co-"));
  execFileSync("git", ["init", "-q", d], { env: baseEnv() });
  execFileSync("git", ["-C", d, "config", `http.${base}/.extraheader`, `AUTHORIZATION: basic ${STALE_B64}`], { env: baseEnv() });
  return d;
}

test("job git env: ls-remote works with a temp HOME and a stale checkout extraheader", async () => {
  const env = { ...baseEnv(), ...(await jobEnv()), PATH: process.env.PATH, AIQ_APP_DIR: appDir };
  env.HOME = fs.mkdtempSync(path.join(tmp, "home-")); // actions/checkout's temp HOME
  const r = await run("git", ["-C", checkoutLikeRepo(), "ls-remote", `${base}/acme/widgets.git`, "HEAD"], { env });
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /^[0-9a-f]{40}\tHEAD$/m);
});

test("job git env without the extraheader entry sends the stale token (what the long-job fix prevents)", async () => {
  const env = { ...baseEnv(), ...(await jobEnv({ dropExtraheader: true })), PATH: process.env.PATH, AIQ_APP_DIR: appDir };
  env.HOME = fs.mkdtempSync(path.join(tmp, "home-"));
  const r = await run("git", ["-C", checkoutLikeRepo(), "ls-remote", `${base}/acme/widgets.git`, "HEAD"], { env });
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /403/);
});

test("job git env without AIQ_APP_DIR can't authenticate under a temp HOME", async () => {
  const env = { ...baseEnv(), ...(await jobEnv()), PATH: process.env.PATH };
  delete env.AIQ_APP_DIR;
  env.HOME = fs.mkdtempSync(path.join(tmp, "home-"));
  const r = await run("git", ["-C", checkoutLikeRepo(), "ls-remote", `${base}/acme/widgets.git`, "HEAD"], { env });
  assert.notEqual(r.code, 0);
});

// ---- gh wrapper ----

/** A fake "real gh" that prints which token it got. With FAKE_REENTER it calls `gh` once more. */
function ghFixture() {
  const d = fs.mkdtempSync(path.join(tmp, "gh-"));
  const job = path.join(d, "job-bin");
  const real = path.join(d, "real");
  fs.mkdirSync(job);
  fs.mkdirSync(real);
  fs.copyFileSync(wrapper, path.join(job, "gh"));
  fs.chmodSync(path.join(job, "gh"), 0o755);
  fs.writeFileSync(path.join(real, "gh"), `#!/usr/bin/env bash
if [[ -n "\${FAKE_REENTER:-}" && -z "\${FAKE_DEPTH:-}" ]]; then export FAKE_DEPTH=1; exec gh "$@"; fi
echo "token=\${GH_TOKEN:-none} wrapped=\${AIQ_GH_WRAPPED:-} args=$*"
`, { mode: 0o755 });
  return { job, real, env: { ...baseEnv(), PATH: `${job}:${real}:${process.env.PATH}`, AIQ_APP_DIR: appDir, AIQ_ALLOWED_REPOS: ALLOW, AIQ_CREDENTIAL_HELPER: path.join(prefix, "bin/aiq-git-credential-app") } };
}

async function liveToken() {
  const r = await run(path.join(prefix, "bin/aiq-git-credential-app"), ["token", "acme/widgets"], { env: { ...baseEnv(), AIQ_APP_DIR: appDir, AIQ_ALLOWED_REPOS: ALLOW } });
  assert.equal(r.code, 0, r.stderr);
  return r.stdout.trim();
}

test("gh wrapper: a working GH_TOKEN is passed through unchanged", async () => {
  const fx = ghFixture();
  const tok = await liveToken();
  const r = await run("gh", ["pr", "list"], { env: { ...fx.env, GH_TOKEN: tok } });
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, new RegExp(`token=${tok} wrapped=1 args=pr list`));
});

test("gh wrapper: an expired GH_TOKEN is replaced by a helper-minted token for the repo", async () => {
  const fx = ghFixture();
  const old = await liveToken();
  await fetch(`${api}/_expire`, { method: "POST" });
  const r = await run("gh", ["issue", "view", "1", "-R", "acme/widgets"], { env: { ...fx.env, GH_TOKEN: old } });
  assert.equal(r.code, 0, r.stderr);
  const got = /token=(\S+)/.exec(r.stdout)[1];
  assert.notEqual(got, old);
  assert.ok(stub.tokens.get(got)?.live);
  assert.deepEqual(stub.tokens.get(got).repos, ["widgets"]);
});

test("gh wrapper: no token at all mints one for AIQ_TARGET_REPO; no repo leaves gh alone", async () => {
  const fx = ghFixture();
  const r = await run("gh", ["api", "user"], { env: { ...fx.env, AIQ_TARGET_REPO: "acme/other" } });
  const got = /token=(\S+)/.exec(r.stdout)[1];
  assert.deepEqual(stub.tokens.get(got)?.repos, ["other"]);
  const cwd = fs.mkdtempSync(path.join(tmp, "norepo-"));
  const r2 = await run("gh", ["auth", "status"], { env: fx.env, cwd });
  assert.match(r2.stdout, /token=none/);
});

test("gh wrapper: -R for a repo not on the allowlist gets no minted token", async () => {
  const fx = ghFixture();
  const r = await run("gh", ["pr", "list", "-R", "acme/other"], { env: fx.env });
  assert.match(r.stdout, /token=none/);
  assert.match(r.stderr, /not in AIQ_ALLOWED_REPOS/);
  assert.match(r.stderr, /could not mint an App token for acme\/other/);
});

test("gh wrapper: recursion guard (re-entry goes straight to the real gh; never execs itself)", async () => {
  const fx = ghFixture();
  const tok = await liveToken();
  // The real gh calls `gh` again: the second wrapper entry must not loop or re-mint.
  const r = await run("gh", ["x"], { env: { ...fx.env, GH_TOKEN: tok, FAKE_REENTER: "1" } });
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, new RegExp(`token=${tok} wrapped=1`));
  // AIQ_REAL_GH pointing at the wrapper (or a copy of it) is refused, not followed.
  const copy = path.join(fx.real, "..", "copy-gh");
  fs.copyFileSync(wrapper, copy);
  for (const target of [path.join(fx.job, "gh"), copy]) {
    const r2 = await run("gh", ["x"], { env: { ...fx.env, AIQ_REAL_GH: target } });
    assert.equal(r2.code, 127);
    assert.match(r2.stderr, /no real gh/);
  }
  // A second copy of the wrapper later on PATH is skipped.
  const dup = fs.mkdtempSync(path.join(tmp, "dup-"));
  fs.copyFileSync(wrapper, path.join(dup, "gh"));
  fs.chmodSync(path.join(dup, "gh"), 0o755);
  const r3 = await run("gh", ["y"], { env: { ...fx.env, GH_TOKEN: tok, PATH: `${fx.job}:${dup}:${fx.real}:${process.env.PATH}` } });
  assert.match(r3.stdout, /args=y/);
});
