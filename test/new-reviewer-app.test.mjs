import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const SCRIPT = new URL("../bin/new-reviewer-app.mjs", import.meta.url).pathname;

/** Starts the script with a fake gh and a fake GitHub API. */
async function start(t, { args = [], failOn = "" } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "aiq-app-"));
  const log = join(dir, "gh.log");
  const gh = join(dir, "gh");
  writeFileSync(gh, `#!/usr/bin/env bash
if [[ "$1" == secret ]]; then echo "$* <- $(cat)" >> "${log}"; else echo "$*" >> "${log}"; fi
[[ -n "${failOn}" && "$*" == *"${failOn}"* ]] && { echo nope >&2; exit 1; }
exit 0
`);
  chmodSync(gh, 0o755);
  const asked = [];
  const api = http.createServer((req, res) => {
    asked.push(`${req.method} ${req.url}`);
    res.end(JSON.stringify({ id: 42, slug: "my-reviewer", pem: "THE-KEY" }));
  });
  await new Promise((r) => api.listen(0, "127.0.0.1", r));
  const child = spawn(process.execPath, [SCRIPT, "--control", "me/ops", ...args], {
    env: { ...process.env, AIQ_GH: gh, AIQ_GITHUB_API: `http://127.0.0.1:${api.address().port}` },
  });
  t.after(() => { child.kill(); api.close(); });
  let out = "";
  const exit = new Promise((r) => child.on("close", r));
  const url = await new Promise((resolve) => {
    const read = (d) => { out += d; const m = out.match(/Open (http:\S+)\//); if (m) resolve(m[1]); };
    child.stdout.on("data", read);
    child.stderr.on("data", read);
    exit.then(() => resolve(null));
  });
  return { url, exit, asked, output: () => out, calls: () => (existsSync(log) ? readFileSync(log, "utf8") : "") };
}
const unescape = (s) => s.replace(/&#(\d+);/g, (_, n) => String.fromCharCode(n));
async function form(url) {
  const html = await (await fetch(`${url}/`)).text();
  const action = unescape(html.match(/action="([^"]+)"/)[1]);
  return { action, state: new URL(action).searchParams.get("state"), manifest: JSON.parse(unescape(html.match(/name="manifest" value="([^"]+)"/)[1])) };
}

test("asks for review access only, and stores the key without showing it", async (t) => {
  const s = await start(t, { args: ["--name", "my-reviewer", "--public"] });
  const { action, state, manifest } = await form(s.url);
  assert.match(action, /^https:\/\/github\.com\/settings\/apps\/new\?state=/);
  assert.deepEqual(manifest.default_permissions, { pull_requests: "write" });
  assert.equal(manifest.public, true);
  assert.equal(manifest.hook_attributes.active, false);
  assert.equal(manifest.redirect_url, `${s.url}/created`);
  const done = await (await fetch(`${s.url}/created?code=abc&state=${state}`)).text();
  assert.equal(await s.exit, 0);
  assert.deepEqual(s.asked, ["POST /app-manifests/abc/conversions"]);
  assert.match(s.calls(), /secret set AIQ_REVIEWER_APP_ID -R me\/ops --env ai-queue-reviewer <- 42/);
  assert.match(s.calls(), /secret set AIQ_REVIEWER_APP_PRIVATE_KEY -R me\/ops --env ai-queue-reviewer <- THE-KEY/);
  assert.match(s.output(), /my-reviewer\[bot\]/);
  assert.ok(!`${done}${s.output()}`.includes("THE-KEY"));
});

test("a wrong state gets nothing done", async (t) => {
  const s = await start(t);
  assert.equal((await fetch(`${s.url}/created?code=abc&state=bad`)).status, 400);
  assert.deepEqual(s.asked, []);
  assert.doesNotMatch(s.calls(), /secret/);
});

test("--org makes it the organization's App, private by default", async (t) => {
  const s = await start(t, { args: ["--org", "acme"] });
  const { action, manifest } = await form(s.url);
  assert.match(action, /\/organizations\/acme\/settings\/apps\/new/);
  assert.equal(manifest.public, false);
});

test("stops before creating anything when the environment is missing", async (t) => {
  const s = await start(t, { failOn: "environments/ai-queue-reviewer" });
  assert.equal(s.url, null);
  assert.equal(await s.exit, 1);
  assert.match(s.output(), /needs an environment/);
});

test("a secret that can't be stored is an error that says what to do", async (t) => {
  const s = await start(t, { failOn: "AIQ_REVIEWER_APP_PRIVATE_KEY" });
  const { state } = await form(s.url);
  const res = await fetch(`${s.url}/created?code=abc&state=${state}`);
  assert.equal(res.status, 500);
  assert.equal(await s.exit, 1);
  assert.match(s.output(), /Create a new key/);
  assert.ok(!s.output().includes("THE-KEY"));
});
