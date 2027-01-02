// The token broker end to end against the stub GitHub: tickets, scopes, the agent's helper and the
// workflow's wiring.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Grants, narrow, parseConfig, UNUSED_MS } from "../lib/token-broker.mjs";
import { startStub } from "./stub-github.mjs";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const read = (f) => fs.readFileSync(path.join(root, f), "utf8");
let tmp, stub, broker, url, cfgFile, raw, boardLog;

function run(args, { env = {}, input = "", cmd = process.execPath } = {}) {
  return new Promise((resolve) => {
    const p = spawn(cmd, args, { env: { PATH: process.env.PATH, HOME: tmp, ...env } });
    let stdout = "", stderr = "";
    p.stdout.on("data", (c) => (stdout += c));
    p.stderr.on("data", (c) => (stderr += c));
    p.on("close", (code) => resolve({ code, stdout, stderr }));
    p.stdin.end(input);
  });
}

async function startBroker() {
  broker = spawn(process.execPath, [path.join(root, "bin/token-broker.mjs"), "--config", cfgFile], {
    env: { PATH: `${tmp}/bin:${process.env.PATH}`, HOME: tmp, AIQ_GITHUB_API: `http://127.0.0.1:${stub.port}/api`, SECRET_OF_THE_HOST: "x" } });
  let out = "";
  broker.log = () => out;
  broker.stderr.on("data", (c) => (out += c));
  await new Promise((resolve, reject) => {
    broker.stdout.on("data", (c) => { out += c; const m = /listening on 127\.0\.0\.1:(\d+)/.exec(out); if (m) { url = `http://127.0.0.1:${m[1]}`; resolve(); } });
    broker.on("exit", () => reject(new Error(out)));
  });
}
const stopBroker = () => new Promise((r) => { broker.on("exit", r); broker.kill(); });

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aiq-broker-"));
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  fs.mkdirSync(path.join(tmp, "app"));
  fs.writeFileSync(path.join(tmp, "app/app-id"), "4242\n");
  fs.writeFileSync(path.join(tmp, "app/private-key.pem"), privateKey.export({ type: "pkcs1", format: "pem" }));
  const repos = path.join(tmp, "repos");
  for (const r of ["web", "docs", "infra"]) execFileSync("git", ["init", "-q", "--bare", path.join(repos, "acme", `${r}.git`)]);
  stub = await startStub({ repos, publicKey: publicKey.export({ type: "spki", format: "pem" }), appId: "4242" });
  // A gh that only records what it was asked, for the move to Running.
  boardLog = path.join(tmp, "gh.log");
  fs.mkdirSync(path.join(tmp, "bin"));
  fs.writeFileSync(path.join(tmp, "bin/gh"), `#!/bin/sh\necho "$GH_TOKEN $*" >> ${boardLog}\nexit 1\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(tmp, "board"), "board-pat\n");
  raw = { listen: "127.0.0.1:0", socket: path.join(tmp, "c.sock"), state: path.join(tmp, "tickets.json"),
    repos: ["acme/web"], apps: [{ owners: ["acme"], dir: path.join(tmp, "app"), login: "acme-ai[bot]" }],
    extra_repos: { "acme/web": ["acme/docs:read"] }, board_token_file: path.join(tmp, "board") };
  cfgFile = path.join(tmp, "config.json");
  fs.writeFileSync(cfgFile, JSON.stringify(raw));
  await startBroker();
});
after(async () => { broker?.kill(); stub?.server.close(); if (tmp) fs.rmSync(tmp, { recursive: true, force: true }); });

let n = 0;
async function step(script, args, env = {}) {
  const out = path.join(tmp, `out-${n++}`);
  const r = await run([path.join(root, script), ...args], { env: { GITHUB_OUTPUT: out, AIQ_BROKER_SOCKET: raw.socket, AIQ_BROKER_URL: url, ...env } });
  r.outputs = fs.existsSync(out) ? Object.fromEntries(fs.readFileSync(out, "utf8").trim().split("\n").map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)])) : {};
  return r;
}
const grant = async (...a) => (await step("bin/broker-grant.mjs", ["grant", "--repo", "acme/web", ...a])).outputs;
const helper = (target, ticket) => run([path.join(root, "runner/git-credential-app.mjs"), "token", target], { env: { AIQ_BROKER_URL: url, AIQ_BROKER_TICKET: ticket } });

test("a job's ticket gets a token for its repo, through the step and through the runner's helper", async () => {
  const { ticket, post_ticket } = await grant();
  assert.match(ticket, /^aiqt_/);
  assert.equal(post_ticket, "");
  const r = await step("bin/broker-token.mjs", [], { AIQ_BROKER_TICKET: ticket });
  assert.equal(r.code, 0, r.stdout);
  assert.equal(r.outputs.login, "acme-ai[bot]");
  assert.deepEqual(stub.tokens.get(r.outputs.token).repos, ["web"]);
  assert.deepEqual(stub.tokens.get(r.outputs.token).permissions, { contents: "write", metadata: "read", pull_requests: "write", issues: "write" });
  // Masked before anything could print them.
  assert.ok(r.stdout.includes(`::add-mask::${ticket}`) && r.stdout.includes(`::add-mask::${r.outputs.token}`));
  const h = await helper("acme/web", ticket);
  assert.ok(stub.tokens.get(h.stdout.trim())?.live, h.stderr);
  const g = await run([path.join(root, "runner/git-credential-app.mjs"), "get"], { env: { AIQ_BROKER_URL: url, AIQ_BROKER_TICKET: ticket }, input: "protocol=https\nhost=github.com\npath=acme/web.git\n\n" });
  assert.match(g.stdout, /^username=x-access-token\npassword=ghs_/);
});

test("other repos: refused, or read-only when the config lists them", async () => {
  const { ticket } = await grant();
  const before = stub.tokenRequests.length;
  for (const repo of ["acme/infra", "other/web"]) {
    const r = await helper(repo, ticket);
    assert.notEqual(r.code, 0);
    assert.equal(r.stdout, "");
    assert.match(r.stderr, /may not get a token/);
  }
  assert.equal(stub.tokenRequests.length, before, "GitHub was not asked");
  const r = await helper("acme/docs", ticket);
  assert.ok(Object.values(stub.tokens.get(r.stdout.trim()).permissions).every((v) => v === "read"));
  const no = await step("bin/broker-grant.mjs", ["grant", "--repo", "acme/infra"]);
  assert.notEqual(no.code, 0);
  assert.match(no.stdout, /not in the broker's repos/);
  const not = await step("bin/broker-grant.mjs", ["grant", "--repo", "acme/web", "--allowed", "acme/api"]);
  assert.match(not.stdout, /not in allowed_repos/);
});

test("a tool can ask for fewer permissions, and never gets more than the job may have", async () => {
  const ask = async (ticket, permissions, repo) => {
    const r = await fetch(`${url}/token`, { method: "POST", body: JSON.stringify({ ticket, repo, permissions }) });
    return { status: r.status, ...(await r.json()) };
  };
  const { ticket } = await grant();
  const r = await ask(ticket, { contents: "read", pull_requests: "write", workflows: "write", actions: "read" });
  assert.deepEqual(r.permissions, { contents: "read", pull_requests: "write", metadata: "read" });
  assert.deepEqual(stub.tokens.get(r.token).permissions, r.permissions);
  const all = await ask(ticket);
  assert.deepEqual(all.permissions, { contents: "write", metadata: "read", pull_requests: "write", issues: "write" });
  const docs = await ask(ticket, { contents: "write" }, "acme/docs");
  assert.deepEqual(docs.permissions, { contents: "read", metadata: "read" }, "a read-only repo stays read-only");
  const review = await grant("--review");
  assert.deepEqual((await ask(review.ticket, { contents: "write" })).permissions, { contents: "read", metadata: "read" });

  const before = stub.tokenRequests.length;
  for (const bad of [{}, [], "contents", { contents: "admin" }, { "a b": "read" }, { contents: null }, { workflows: "write" }, { toString: "read" }]) {
    const no = await ask(ticket, bad);
    assert.equal(no.status, 403, JSON.stringify(bad));
    assert.match(no.error, /^permissions: /);
  }
  assert.equal(stub.tokenRequests.length, before, "GitHub was not asked");
});

test("workflows: only when the App's list has it and the tool asks for it, or asks for nothing", () => {
  const allowed = { contents: "write", metadata: "read", workflows: "write" };
  assert.deepEqual(narrow(allowed, { contents: "write" }), { contents: "write", metadata: "read" });
  assert.deepEqual(narrow(allowed, { contents: "write", workflows: "write" }), allowed);
  assert.deepEqual(narrow(allowed, { contents: "write", workflows: "read" }), { contents: "write", metadata: "read" });
  assert.deepEqual(narrow(allowed), allowed);
});

test("a review's ticket can't write, and its posting ticket can't push", async () => {
  const { ticket, post_ticket } = await grant("--review");
  const r = await step("bin/broker-token.mjs", [], { AIQ_BROKER_TICKET: ticket, POST_TICKET: post_ticket });
  assert.ok(Object.values(stub.tokens.get(r.outputs.token).permissions).every((v) => v === "read"));
  assert.deepEqual(stub.tokens.get(r.outputs.post_token).permissions, { contents: "read", metadata: "read", pull_requests: "write", issues: "write" });
  await step("bin/broker-grant.mjs", ["revoke"], { AIQ_BROKER_TICKET: ticket });
  assert.notEqual((await helper("acme/web", post_ticket)).code, 0, "both end together");
});

test("no ticket, a wrong one or an ended one: no token, and the job says why", async () => {
  for (const t of ["", "aiqt_wrong"]) {
    const r = await step("bin/broker-token.mjs", [], { AIQ_BROKER_TICKET: t });
    assert.equal(r.code, 1);
    assert.match(r.outputs.error, /^no token from the token broker: /);
    assert.equal(r.outputs.token, undefined);
  }
  const { ticket } = await grant();
  assert.equal((await helper("acme/web", ticket)).code, 0);
  await step("bin/broker-grant.mjs", ["revoke"], { AIQ_BROKER_TICKET: ticket });
  assert.match((await helper("acme/web", ticket)).stderr, /unknown or expired ticket/);
  const down = await step("bin/broker-token.mjs", [], { AIQ_BROKER_TICKET: "x", AIQ_BROKER_URL: "http://127.0.0.1:1" });
  assert.match(down.outputs.error, /can't reach it/);
});

test("--install: in later steps git and gh get new tokens on a runner with no helper of its own", async () => {
  const { ticket } = await grant();
  const t = fs.mkdtempSync(path.join(tmp, "rt '-"));
  const files = { GITHUB_ENV: path.join(t, "env"), GITHUB_PATH: path.join(t, "path") };
  const base = `http://127.0.0.1:${stub.port}`;
  const r = await run([path.join(root, "bin/broker-token.mjs"), "--install"], { env: { RUNNER_TEMP: t, GITHUB_SERVER_URL: base, GIT_CONFIG_COUNT: "1", ...files } });
  assert.equal(r.code, 0, r.stderr);
  const set = Object.fromEntries(fs.readFileSync(files.GITHUB_ENV, "utf8").trim().split("\n").map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
  assert.equal(set.GIT_CONFIG_COUNT, "5");
  const real = path.join(t, "real");
  fs.mkdirSync(real);
  fs.writeFileSync(path.join(real, "gh"), '#!/bin/sh\necho "$GH_TOKEN"\n', { mode: 0o755 });
  const env = { ...set, GIT_CONFIG_KEY_0: "user.name", GIT_CONFIG_VALUE_0: "host", AIQ_BROKER_URL: url, AIQ_BROKER_TICKET: ticket, AIQ_TARGET_REPO: "acme/web",
    PATH: `${fs.readFileSync(files.GITHUB_PATH, "utf8").trim()}:${real}:${process.env.PATH}`, AIQ_GITHUB_API: `${base}/api` };
  const git = await run(["ls-remote", `${base}/acme/web.git`], { cmd: "git", env });
  assert.equal(git.code, 0, git.stderr);
  // An expired token: gh gets a new one.
  const gh = await run(["api", "x"], { cmd: "gh", env: { ...env, GH_TOKEN: "ghs_expired" } });
  assert.ok(stub.tokens.get(gh.stdout.trim())?.live, gh.stderr);
});

test("agents can't make or end tickets: that door is the socket, open to its group only", async () => {
  for (const p of ["/grant", "/revoke"]) assert.equal((await fetch(url + p, { method: "POST", body: '{"repo":"acme/web"}' })).status, 404);
  assert.equal(fs.statSync(raw.socket).mode & 0o777, 0o660);
  assert.equal((await fetch(`${url}/token`, { method: "POST", body: "x".repeat(20000) }).catch(() => ({ status: 403 }))).status, 403);
});

test("tickets survive a broker restart; the disk and the log hold neither tickets nor tokens", async () => {
  const { ticket } = await grant();
  await stopBroker();
  const log = broker.log();
  assert.ok(!/aiqt_|ghs_|board-pat/.test(log), log);
  const disk = fs.readFileSync(raw.state, "utf8");
  assert.ok(!disk.includes("aiqt_") && !disk.includes("ghs_"));
  assert.equal(fs.statSync(raw.state).mode & 0o777, 0o600);
  await startBroker();
  assert.equal((await helper("acme/web", ticket)).code, 0);
});

test("the first token moves the board item to Running, once; revoke says when another job is on it", async () => {
  const board = ["--board-owner", "acme", "--board-number", "3", "--board-url", "https://github.com/acme/web/issues/7"];
  const a = await grant(...board), b = await grant(...board);
  fs.rmSync(boardLog, { force: true });
  await helper("acme/web", a.ticket);
  for (let i = 0; i < 100 && !fs.existsSync(boardLog); i++) await new Promise((r) => setTimeout(r, 50));
  assert.match(fs.readFileSync(boardLog, "utf8"), /^board-pat project /);
  const lines = fs.readFileSync(boardLog, "utf8");
  await helper("acme/web", a.ticket);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(fs.readFileSync(boardLog, "utf8"), lines);
  await helper("acme/web", b.ticket);
  assert.equal((await step("bin/broker-grant.mjs", ["revoke"], { AIQ_BROKER_TICKET: a.ticket })).outputs.busy, "true");
  assert.equal((await step("bin/broker-grant.mjs", ["revoke"], { AIQ_BROKER_TICKET: b.ticket })).outputs.busy, "false");
});

test("an unused ticket outlives a day in the queue; a used one ends an hour after the job's limit", () => {
  let now = 1e12;
  const g = new Grants(parseConfig({ ...raw, listen: "127.0.0.1:1" }), { now: () => now });
  const { ticket } = g.issue({ repo: "acme/web", minutes: 60 });
  now += 24 * 3600e3;
  assert.equal(g.use(ticket).started, true);
  now += 119 * 60e3;
  assert.equal(g.use(ticket).started, false);
  now += 2 * 60e3;
  assert.throws(() => g.use(ticket), /expired/);
  const late = g.issue({ repo: "acme/web" }).ticket;
  now += UNUSED_MS + 1;
  assert.throws(() => g.use(late), /expired/);
});

test("config: what is missing or wrong is named", () => {
  const bad = (o, re) => assert.throws(() => parseConfig({ ...raw, ...o }), re);
  bad({ repos: [] }, /repos/);
  bad({ repos: ["other/x"] }, /no App has the owner of other\/x/);
  bad({ listen: "8099" }, /listen/);
  bad({ socket: "c.sock" }, /socket/);
  bad({ apps: [{ ...raw.apps[0], permissions: { contents: "admin" } }] }, /permission/);
  bad({ extra_repos: { "acme/web": ["docs"] } }, /extra_repos/);
  const g = new Grants(parseConfig({ ...raw, apps: [{ ...raw.apps[0], permissions: { contents: "write", workflows: "write" } }] }));
  // GitHub has no read level for workflows, so a read-only token leaves it out.
  assert.deepEqual(g.use(g.issue({ repo: "acme/web", review: true }).ticket).permissions, { contents: "read" });
});

test("agent-job.yml: with broker_url the agent job mints nothing and moves no board item", () => {
  const wf = read(".github/workflows/agent-job.yml");
  const agent = wf.slice(wf.indexOf("\n  agent:\n"), wf.indexOf("\n  close:\n"));
  const steps = agent.split(/\n(?= {6}- name: )/).slice(1);
  for (const s of steps.filter((x) => x.includes("create-github-app-token@"))) assert.match(s, /if: [^\n]*steps\.target\.outputs\.app != 'broker'/, s);
  for (const s of steps.filter((x) => x.includes("secrets.board_token"))) assert.match(s, /if: [^\n]*inputs\.broker_url == ''/, s);
  const close = wf.slice(wf.indexOf("\n  close:\n"));
  assert.match(close, /if: \$\{\{ always\(\) && inputs\.broker_url != '' \}\}/);
  assert.match(close, /runs-on: \$\{\{ fromJSON\(inputs\.ready_labels/);
  assert.match(close, /\*\) STATUS=Failed ;;/);
  for (const f of ["agent.yml", "review.yml"]) {
    const t = read(`template/control-repo/.github/workflows/${f}`);
    assert.match(t, /broker_url: \$\{\{ vars\.AIQ_BROKER_URL \}\}/);
    assert.match(t, /ready_labels: /);
  }
});

test("install-runner --auth broker: the job env names no App key", async () => {
  const env = async (auth) => (await run([path.join(root, "runner/install-runner.sh"), "--user", "u", "--auth", auth, "--name", "n", "--repo", "acme/control", "--print-env"], { cmd: "bash" })).stdout;
  const b = await env("broker");
  assert.ok(!/^AIQ_APP_DIR=/m.test(b));
  assert.match(b, /^AIQ_CREDENTIAL_HELPER=/m);
  assert.match(await env("app"), /^AIQ_APP_DIR=\/var\/lib\/u\/app$/m);
});
