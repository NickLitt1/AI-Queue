import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PAUSED_LABEL, applyPlan, wantedHeader } from "../lib/governor.mjs";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const now = new Date("2026-12-15T20:31:00Z");
const state = (over = {}) => ({
  updatedAt: "2026-12-15T20:29:00Z",
  timezone: "America/New_York",
  pace: { ais: { claude: { cap: 1, tier: "throttle", gap: 0.2 } } },
  runners: { claude: { installed: 2, listening: 1, busy: 0 } },
  wants: {
    labels: [
      { ai: "claude", unit: "u1", repo: "o/ops", id: 11, paused: false },
      { ai: "claude", unit: "u2", repo: "o/ops", id: 12, paused: true },
    ],
    boards: [{ owner: "o", number: 3 }],
    fleet: { claude: { repo: "o/ops", label: "claude-agent" } },
  },
  ...over,
});

test("applyPlan: labels on the control repo's runners, boards of the watch owner, fleet from the control repo", () => {
  const p = applyPlan(state(), { control: "o/ops", owner: "o", now });
  assert.equal(p.error, undefined);
  assert.deepEqual(p.labels.map((l) => [l.unit, l.id, l.paused]), [["u1", 11, false], ["u2", 12, true]]);
  assert.deepEqual(p.boards, [{ owner: "o", number: 3 }]);
  assert.deepEqual(p.fleet, { claude: { repo: "o/ops", label: "claude-agent" } });
  assert.deepEqual(p.skipped, []);
});

test("applyPlan: a tampered state file can't reach other repos, other owners' boards or other labels", () => {
  const s = state();
  s.wants.labels.push({ unit: "x", repo: "evil/repo", id: 1, paused: true }, { unit: "y", repo: "o/ops", id: "1; rm", paused: true });
  s.wants.boards.push({ owner: "someone-else", number: 1 }, { owner: "o", number: -2 });
  s.wants.fleet.grok = { repo: "evil/repo" };
  const p = applyPlan(s, { control: "o/ops", owner: "o", now });
  assert.deepEqual(p.labels.map((l) => l.unit), ["u1", "u2"]);
  assert.deepEqual(p.boards, [{ owner: "o", number: 3 }]);
  assert.deepEqual(Object.keys(p.fleet), ["claude"]);
  assert.equal(p.skipped.length, 5);
  // No project_owner on the watch job: no header anywhere.
  assert.deepEqual(applyPlan(state(), { control: "o/ops", owner: "", now }).boards, []);
});

test("applyPlan: a stale, empty or pre-#46 state file applies nothing", () => {
  assert.match(applyPlan(state({ updatedAt: "2026-12-15T19:00:00Z" }), { control: "o/ops", owner: "o", now }).error, /91 min old/);
  assert.match(applyPlan(state({ wants: undefined }), { control: "o/ops", owner: "o", now }).error, /no wants/);
  assert.match(applyPlan(null, { control: "o/ops", owner: "o", now }).error, /not a JSON object/);
  assert.match(applyPlan(state({ updatedAt: "x" }), { control: "o/ops", owner: "o", now }).error, /no updatedAt/);
});

test("wantedHeader: as of the governor's tick, fleet counts over the host's, one line", () => {
  assert.equal(wantedHeader(state()), "Claude +0.2 · throttled · runners 1/2 │ as of 3:29 PM EST");
  assert.equal(wantedHeader(state(), { claude: { installed: 3, listening: 3, busy: 2 } }), "Claude +0.2 · throttled · runners 3/3, 2 busy │ as of 3:29 PM EST");
  assert.equal(wantedHeader(state({ pace: null, timezone: "Not/AZone" })), "pace unknown │ as of 8:29 PM UTC");
  assert.ok(!wantedHeader(state({ pace: { ais: { "a\nb": { tier: "x\ny" } } } })).includes("\n"));
});

/** A fake gh on PATH: runners API from state.runners, project edit recorded; every call logged. */
function fakeGh(runners, { failAll = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aiq-gov-apply-"));
  const st = path.join(dir, "gh-state.json");
  fs.writeFileSync(st, JSON.stringify({ runners, calls: [], tokens: [] }));
  fs.writeFileSync(path.join(dir, "gh"), `#!/usr/bin/env node
const fs=require("fs");const f=${JSON.stringify(st)};const st=JSON.parse(fs.readFileSync(f,"utf8"));
const a=process.argv.slice(2);st.calls.push(a);st.tokens.push(process.env.GH_TOKEN===undefined?null:process.env.GH_TOKEN);
const save=()=>fs.writeFileSync(f,JSON.stringify(st));
if(${failAll}){save();process.stderr.write("HTTP 403: Resource not accessible");process.exit(1)}
let out="";
const m=a[0]==="api"&&a.find((x)=>x.startsWith("repos/"))?.match(/^repos\\/[^/]+\\/[^/]+\\/actions\\/runners(?:\\/(\\d+))?(?:\\/labels(?:\\/(.+))?)?$/);
if(m&&a.includes("--paginate")){out=st.runners.map((r)=>JSON.stringify(r)).join("\\n")}
else if(m){const r=st.runners.find((x)=>x.id===Number(m[1]));
  if(a.includes("POST"))r.labels.push({name:a[a.indexOf("-f")+1].split("=")[1]});
  else if(a.includes("DELETE"))r.labels=r.labels.filter((l)=>l.name!==m[2]);
  else out=JSON.stringify(r)}
else if(!(a[0]==="project"&&a[1]==="edit")){save();process.exit(9)}
save();process.stdout.write(out);
`);
  fs.chmodSync(path.join(dir, "gh"), 0o755);
  return { dir, gh: () => JSON.parse(fs.readFileSync(st, "utf8")) };
}
// The test's own env may name another gh (AIQ_GH, when it runs inside an agent job): drop it.
const { AIQ_GH: _aiqGh, ...baseEnv } = process.env;
const runner = (id, status, busy, ...labels) => ({ id, status, busy, labels: ["claude-agent", ...labels].map((name) => ({ name })) });

function apply(g, s, args = [], env = {}) {
  const file = path.join(g.dir, "governor.json");
  if (s) fs.writeFileSync(file, JSON.stringify(s));
  return spawnSync("node", [path.join(root, "bin/governor-apply.mjs"), "--control", "o/ops", "--owner", "o", "--state", file, ...args], {
    encoding: "utf8", env: { ...baseEnv, PATH: `${g.dir}:${process.env.PATH}`, GH_TOKEN: "", ...env },
  });
}
const fresh = () => state({ updatedAt: new Date(Date.now() - 60_000).toISOString() });

test("governor-apply: adds and removes aiq-paused only where it has to change, writes the header with fleet counts", () => {
  const g = fakeGh([runner(11, "online", true, PAUSED_LABEL), runner(12, "offline", false), runner(13, "online", false)]);
  const r = apply(g, fresh());
  assert.equal(r.status, 0, r.stderr + r.stdout);
  const { runners, calls } = g.gh();
  assert.deepEqual(runners.map((x) => x.labels.map((l) => l.name)), [["claude-agent"], ["claude-agent", PAUSED_LABEL], ["claude-agent"]]);
  assert.match(r.stdout, /remove aiq-paused on u1/);
  assert.match(r.stdout, /add aiq-paused on u2/);
  const edit = calls.find((c) => c[0] === "project");
  assert.deepEqual(edit.slice(0, 5), ["project", "edit", "3", "--owner", "o"]);
  assert.match(edit[6], /^Claude \+0\.2 · throttled · runners 2\/3, 1 busy │ as of /);
  // Again: labels already right, so only reads and the header.
  apply(g, null);
  const again = g.gh().calls.slice(calls.length);
  assert.ok(!again.some((c) => c.includes("POST") || c.includes("DELETE")));
});

test("governor-apply: GH_TOKEN empty is dropped (host login, as before); set, it is what gh gets", () => {
  const g = fakeGh([runner(11, "online", false), runner(12, "offline", false)]);
  apply(g, fresh());
  assert.ok(g.gh().tokens.every((t) => t === null));
  const h = fakeGh([runner(11, "online", false), runner(12, "offline", false)]);
  apply(h, fresh(), [], { GH_TOKEN: "test-value" });
  assert.ok(h.gh().tokens.length && h.gh().tokens.every((t) => t === "test-value"));
});

test("governor-apply: dry run, a missing or stale state file, and gh failures change nothing and exit 0", () => {
  const g = fakeGh([runner(11, "online", false, PAUSED_LABEL), runner(12, "offline", false)]);
  let r = apply(g, fresh(), ["--dry-run"]);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /would remove aiq-paused on u1/);
  assert.ok(!g.gh().calls.some((c) => c.includes("POST") || c.includes("DELETE") || c[0] === "project"));

  const empty = fakeGh([]);
  r = spawnSync("node", [path.join(root, "bin/governor-apply.mjs"), "--control", "o/ops", "--state", path.join(empty.dir, "none.json")], {
    encoding: "utf8", env: { ...baseEnv, PATH: `${empty.dir}:${process.env.PATH}` },
  });
  assert.equal(r.status, 0);
  assert.match(r.stdout, /no governor state/);
  assert.equal(empty.gh().calls.length, 0);

  r = apply(empty, state());
  assert.equal(r.status, 0);
  assert.match(r.stdout, /::warning::.*min old/);
  assert.equal(empty.gh().calls.length, 0);

  const bad = fakeGh([], { failAll: true });
  r = apply(bad, fresh());
  assert.equal(r.status, 0);
  assert.match(r.stdout, /::warning::governor-apply: u1: aiq-paused label: gh api repos\/o\/ops\/actions\/runners\/11: exit 1: HTTP 403/);
  assert.match(r.stdout, /header not written/);
});

test("governor.mjs: records labels, boards and fleet in its state file and calls no gh at all", () => {
  const g = fakeGh([]);
  const dir = g.dir;
  // Fake systemctl: two runner units, u1 listening and idle, u2 stopped; .runner files in their dirs.
  for (const [u, id] of [["u1", 11], ["u2", 12]]) {
    fs.mkdirSync(path.join(dir, u));
    fs.writeFileSync(path.join(dir, u, ".runner"), "﻿" + JSON.stringify({ agentId: id, gitHubUrl: "https://github.com/o/ops" }));
  }
  fs.writeFileSync(path.join(dir, "systemctl"), `#!/usr/bin/env node
const a=process.argv.slice(2);const u=(a[a.length-1]||"").replace(/\\.service$/,"");
if(a[1]==="is-active"){process.stdout.write(u==="u1"?"active\\n":"inactive\\n");process.exit(u==="u1"?0:3)}
if(a.includes("WorkingDirectory"))process.stdout.write(${JSON.stringify(dir)}+"/"+u+"\\n");
if(a.includes("ControlGroup"))process.stdout.write("/nonexistent-aiq-test\\n");
`);
  fs.chmodSync(path.join(dir, "systemctl"), 0o755);
  fs.writeFileSync(path.join(dir, "pace.mjs"), `console.log(JSON.stringify({ais:{claude:{cap:1,tier:"throttle",gap:0.2}}}))`);
  const stateFile = path.join(dir, "state.json");
  fs.writeFileSync(path.join(dir, "cfg.json"), JSON.stringify({
    pace: [process.execPath, path.join(dir, "pace.mjs")], groups: { claude: ["u1", "u2"] }, boards: [{ owner: "o", number: 3 }],
    timezone: "UTC", state: stateFile, manageRunners: true, fleet: { claude: { repo: "o/ops", label: "claude-agent" } },
  }));
  const r = spawnSync(process.execPath, [path.join(root, "bin/governor.mjs"), "--config", path.join(dir, "cfg.json")], {
    encoding: "utf8", env: { ...baseEnv, PATH: `${dir}:${process.env.PATH}` },
  });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.equal(g.gh().calls.length, 0, "governor called gh");
  const s = JSON.parse(fs.readFileSync(stateFile, "utf8"));
  // u1 is busy-unknown (no cgroup) so it stays; cap 1 means u2 is the paused one.
  assert.deepEqual(s.wants.labels, [
    { ai: "claude", unit: "u1", repo: "o/ops", id: 11, paused: false },
    { ai: "claude", unit: "u2", repo: "o/ops", id: 12, paused: true },
  ]);
  assert.deepEqual(s.wants.boards, [{ owner: "o", number: 3 }]);
  assert.deepEqual(s.wants.fleet, { claude: { repo: "o/ops", label: "claude-agent" } });
  assert.match(s.header, /^Claude \+0\.2 · throttled · runners 1\/2, 1 busy │ as of /);
  // And the watch job's step applies exactly that.
  const p = applyPlan(s, { control: "o/ops", owner: "o" });
  assert.deepEqual(p.labels.map((l) => [l.unit, l.paused]), [["u1", false], ["u2", true]]);
});
