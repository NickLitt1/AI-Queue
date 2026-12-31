import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  agentForLabels, budgetFromPace, chooseAgent, countAgentJobs, originAuthor, parseJsonValues, repoFromTitle, runnerLabelsFor, runnersByAgent,
} from "../lib/choose-agent.mjs";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const idle = (online = 1, busy = 0) => ({ online, busy });
const bothIdle = { claude: idle(), grok: idle() };
const line = (d) => {
  assert.equal(d.why.includes("\n"), false, d.why);
  return d;
};

test("idle runner wins, and with no budget the first agent in the list wins", () => {
  // Grok has more idle runners. Budget is unknown, so the list order still wins.
  const d = line(chooseAgent({ agents: ["claude", "grok"], runners: { claude: idle(1), grok: idle(2) } }));
  assert.equal(d.agent, "claude");
  assert.equal(d.why, "claude: idle runner, first in the list");
  assert.equal(d.warning, "");
  assert.equal(line(chooseAgent({ agents: ["claude", "grok"], runners: { claude: idle(0), grok: idle() } })).agent, "grok");
});

test("one offline agent is skipped", () => {
  const d = line(chooseAgent({ agents: ["claude", "grok"], runners: { claude: idle(0), grok: idle() } }));
  assert.equal(d.agent, "grok");
  assert.equal(d.why, "grok: idle runner");
  assert.equal(d.warning, "");
});

test("known budget picks the most left; an unknown budget loses to a known one", () => {
  const known = line(chooseAgent({
    agents: ["claude", "grok"], runners: bothIdle, budget: { claude: -0.1, grok: 1.3 },
  }));
  assert.equal(known.agent, "grok");
  assert.equal(known.why, "grok: idle runner, most budget left (1.3; claude -0.1)");
  const mixed = line(chooseAgent({
    agents: ["claude", "grok"], runners: bothIdle, budget: { grok: 0.2 },
  }));
  assert.equal(mixed.agent, "grok");
  assert.match(mixed.why, /most budget left/);
  const tie = line(chooseAgent({ agents: ["claude", "grok"], runners: bothIdle, budget: { claude: 1, grok: 1 } }));
  assert.equal(tie.agent, "claude");
});

test("a burst of dispatches spreads across the idle runners", () => {
  const runners = { claude: idle(), grok: idle() };
  const queued = { claude: 0, grok: 0 };
  const picks = [];
  for (let i = 0; i < 4; i++) {
    const d = chooseAgent({ agents: ["claude", "grok"], runners, queued });
    picks.push(d.agent);
    queued[d.agent]++;
  }
  assert.deepEqual(picks, ["claude", "grok", "claude", "grok"]);
});

test("when every agent is busy, the shortest queue wins", () => {
  const d = line(chooseAgent({
    agents: ["claude", "grok"],
    runners: { claude: idle(2, 2), grok: idle(1, 1) },
    queued: { claude: 4, grok: 1 },
  }));
  assert.equal(d.agent, "grok");
  assert.equal(d.why, "grok: shortest queue (1; claude 4)");
  const tie = chooseAgent({
    agents: ["claude", "grok"],
    runners: { claude: idle(1, 1), grok: idle(1, 1) },
    queued: { claude: 2, grok: 2 },
  });
  assert.equal(tie.agent, "claude");
});

test("a queued job uses up an idle runner, so the next dispatch does not pick it again", () => {
  const d = chooseAgent({
    agents: ["claude", "grok"], runners: bothIdle, queued: { claude: 1, grok: 0 },
  });
  assert.equal(d.agent, "grok");
  assert.match(d.why, /idle runner/);
});

test("over a repo's limit, choose another agent; over it on every agent, queue anyway", () => {
  const over = line(chooseAgent({
    agents: ["claude", "grok"], runners: bothIdle, repoActive: { claude: 2, grok: 0 }, repoMax: 2,
  }));
  assert.equal(over.agent, "grok");
  assert.equal(over.why, "grok: idle runner (claude at this repo's limit of 2)");
  assert.equal(over.warning, "");
  const none = line(chooseAgent({
    agents: ["claude", "grok"], runners: bothIdle, repoActive: { claude: 3, grok: 2 }, repoMax: 2,
  }));
  assert.equal(none.agent, "claude");
  assert.match(none.why, /no other agent to use/);
  assert.equal(none.warning, "");
  assert.equal(chooseAgent({ agents: ["claude"], runners: { claude: idle() }, repoMax: 0 }).agent, "claude");
});

test("a fix round stays with the agent that opened the PR", () => {
  const d = line(chooseAgent({
    stay: "codex", agents: ["claude", "grok"], runners: bothIdle, error: "the runner list couldn't be read",
  }));
  assert.equal(d.agent, "codex");
  assert.equal(d.why, "codex: fix round stays with the agent that opened the PR");
  assert.equal(d.warning, "");
  assert.equal(chooseAgent({ stay: "auto", agents: ["grok"], runners: { grok: idle() } }).agent, "grok");
});

test("when the choice can't be made, fall back to Claude with a warning", () => {
  const unread = line(chooseAgent({ agents: ["grok"], error: "the runner list couldn't be read" }));
  assert.equal(unread.agent, "claude");
  assert.equal(unread.why, "claude: the runner list couldn't be read");
  assert.equal(unread.warning, "the runner list couldn't be read");
  const offline = line(chooseAgent({ agents: ["claude", "grok"], runners: { claude: idle(0), grok: idle(0) } }));
  assert.equal(offline.agent, "claude");
  assert.match(offline.warning, /no auto agent has a runner online/);
  const unset = line(chooseAgent({ agents: "" }));
  assert.equal(unset.agent, "claude");
  assert.match(unset.warning, /no agents are set up for auto/);
  assert.equal(chooseAgent({ agents: ["nope!", "grok"], runners: { grok: idle() } }).agent, "grok");
});

test("budget left is how far under the governor's pace target the agent is", () => {
  assert.deepEqual(budgetFromPace({ ais: { claude: { gap: 1, tier: "pause" }, grok: { gap: -2 }, codex: { tier: "normal" } } }), { claude: -1, grok: 2 });
  assert.deepEqual(budgetFromPace(null), {});
  assert.deepEqual(budgetFromPace({ ais: {} }), {});
});

test("runners: offline counts as neither online nor busy; a runner must carry every label", () => {
  const labels = { claude: ["claude-agent", "big-host"], grok: ["grok-agent"] };
  const rows = [
    { status: "online", busy: false, labels: [{ name: "claude-agent" }, { name: "big-host" }] },
    { status: "online", busy: true, labels: ["claude-agent", "big-host"] },
    { status: "online", busy: false, labels: ["claude-agent"] },
    { status: "offline", busy: false, labels: ["grok-agent"] },
    { status: "online", busy: false, labels: [{ name: "grok-agent" }] },
  ];
  assert.deepEqual(runnersByAgent(rows, labels), { claude: { online: 2, busy: 1 }, grok: { online: 1, busy: 0 } });
  assert.equal(agentForLabels(["claude-agent", "big-host"], { claude: ["claude-agent"], grok: ["grok-agent"] }), "claude");
});

test("queued jobs count, in-progress jobs count only toward the repo's active total", () => {
  const labels = { claude: ["claude-agent"], grok: ["grok-agent"] };
  const runs = [
    { id: 1, title: "agent o/a #1", jobs: [{ status: "queued", labels: ["claude-agent"] }] },
    { id: 2, title: "agent o/b #2", jobs: [{ status: "queued", labels: ["claude-agent"] }, { status: "in_progress", labels: ["grok-agent"] }] },
    { id: 3, title: "fix-round o/a PR #3", jobs: [{ status: "in_progress", labels: ["grok-agent"] }] },
    { id: 9, title: "agent o/a #9", jobs: [{ status: "queued", labels: ["claude-agent"] }] },
  ];
  assert.deepEqual(countAgentJobs(runs, labels, "O/A", 9), { queued: { claude: 2, grok: 0 }, repoActive: { claude: 1, grok: 1 } });
  assert.equal(repoFromTitle("ship owner/name [job]"), "owner/name");
  assert.equal(repoFromTitle("watch"), "");
});

test("runner labels follow the workflow: Claude and Grok can be overridden, another agent is <name>-agent", () => {
  assert.deepEqual(runnerLabelsFor("claude"), ["claude-agent"]);
  assert.deepEqual(runnerLabelsFor("claude", { claude: '["mine"]' }), ["mine"]);
  assert.deepEqual(runnerLabelsFor("grok", { grok: '["g"]' }), ["g"]);
  assert.deepEqual(runnerLabelsFor("codex"), ["codex-agent"]);
  assert.deepEqual(runnerLabelsFor("auto"), ["claude-agent"]);
  assert.deepEqual(runnerLabelsFor("claude", { claude: "nope" }), ["claude-agent"]);
});

test("the origin marker keeps a fix round on its author, and only from a trusted login", () => {
  const comment = (login, body) => ({ user: { login }, body });
  const origin = (attrs) => comment("me", `opened\n\n<!-- aiq:origin ${attrs} -->`);
  assert.deepEqual(originAuthor([origin("issue=12 agent=codex model=vendor/m-1:x")], "me"), { agent: "codex", model: "vendor/m-1:x" });
  assert.deepEqual(originAuthor([origin("issue=12 agent=codex model=default")], ["me"]), { agent: "codex", model: "" });
  assert.deepEqual(originAuthor([origin("issue=12 model=opus")], "me"), { agent: "claude", model: "opus" });
  assert.deepEqual(originAuthor([origin("issue=12 model=grok")], "me"), { agent: "grok", model: "" });
  assert.deepEqual(originAuthor([origin("issue=12 model=default")], "me"), { agent: "claude", model: "" });
  assert.deepEqual(originAuthor([origin("issue=12 model=not-an-agent")], "me"), { unknown: true });
  assert.deepEqual(originAuthor([comment("someone", "<!-- aiq:origin issue=12 agent=grok model=default -->")], "me"), { untrusted: true });
  assert.equal(originAuthor([comment("me", "no marker")], "me"), null);
});

test("parseJsonValues reads the concatenated objects gh --paginate prints", () => {
  const text = `${JSON.stringify({ a: 1 })}\n{\n  "b": 2\n}\nme\n`;
  assert.deepEqual(parseJsonValues(text), [{ a: 1 }, { b: 2 }, "me"]);
  assert.deepEqual(parseJsonValues(""), []);
});

/** A fake `gh` whose answers are the JSON in FAKE_GH_JSON. */
function fakeGh(spec) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aiq-choose-"));
  const file = path.join(dir, "spec.json");
  const log = path.join(dir, "calls.json");
  fs.writeFileSync(file, JSON.stringify(spec));
  fs.writeFileSync(log, "[]");
  fs.writeFileSync(path.join(dir, "gh"), `#!/usr/bin/env node
const fs = require("fs");
const spec = JSON.parse(fs.readFileSync(${JSON.stringify(file)}, "utf8"));
const log = ${JSON.stringify(log)};
const key = process.argv.slice(2).join(" ");
const calls = JSON.parse(fs.readFileSync(log, "utf8"));
calls.push(key);
fs.writeFileSync(log, JSON.stringify(calls));
const fail = (m) => { process.stderr.write(m); process.exit(1); };
if (key.includes("actions/runners") && spec.failRunners) fail(spec.failRunners);
if (key.startsWith("api user")) { process.stdout.write((spec.login || "me") + "\\n"); process.exit(0); }
if (key.includes("/comments")) { process.stdout.write(spec.comments || ""); process.exit(0); }
if (key.includes("actions/runners")) { process.stdout.write(spec.runners || ""); process.exit(0); }
if (key.includes("/jobs")) {
  const id = (key.match(/runs\\/(\\d+)\\/jobs/) || [])[1];
  const run = (spec.runs || []).find((r) => String(r.id) === id);
  process.stdout.write((run?.jobs || []).map((j) => JSON.stringify(j)).join("\\n"));
  process.exit(0);
}
if (key.includes("workflows/agent.yml/runs")) {
  const status = (key.match(/status=([a-z_]+)/) || [])[1];
  const runs = (spec.runs || []).filter((r) => r.status === status);
  process.stdout.write(runs.map((r) => JSON.stringify({ id: r.id, title: r.title })).join("\\n"));
  process.exit(0);
}
fail("unhandled " + key);
`);
  fs.chmodSync(path.join(dir, "gh"), 0o755);
  return { dir, calls: () => JSON.parse(fs.readFileSync(log, "utf8")) };
}

const runner = (status, busy, ...labels) => JSON.stringify({ status, busy, labels: labels.map((name) => ({ name })) });

function runChoose(spec, env = {}) {
  const g = fakeGh(spec);
  const out = path.join(g.dir, "out");
  const sum = path.join(g.dir, "sum");
  const state = path.join(g.dir, "governor.json");
  if (spec.pace) {
    fs.writeFileSync(state, JSON.stringify({ updatedAt: new Date().toISOString(), pace: { ais: spec.pace } }));
  }
  const r = spawnSync(process.execPath, [path.join(root, "bin/choose-agent.mjs")], {
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${g.dir}:${process.env.PATH}`,
      GITHUB_OUTPUT: out,
      GITHUB_STEP_SUMMARY: sum,
      GITHUB_REPOSITORY: "o/ops",
      GITHUB_RUN_ID: "99",
      AIQ_GOVERNOR_STATE: spec.pace ? state : path.join(g.dir, "missing.json"),
      AIQ_AUTO_AGENTS: "claude,grok",
      GH_TOKEN: "ghp_supersecrettokenvalue",
      ...env,
    },
  });
  const text = fs.existsSync(out) ? fs.readFileSync(out, "utf8") : "";
  const summary = fs.existsSync(sum) ? fs.readFileSync(sum, "utf8").trim() : "";
  const fields = Object.fromEntries(text.split("\n").filter(Boolean).map((l) => {
    const i = l.indexOf("=");
    return [l.slice(0, i), l.slice(i + 1)];
  }));
  return { ...r, fields, summary, calls: g.calls() };
}

test("the choose script writes the agent, the summary line, and never the token", () => {
  const r = runChoose({
    runners: [runner("online", false, "claude-agent"), runner("online", false, "grok-agent")].join("\n"),
  });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.equal(r.fields.agent, "claude");
  assert.equal(r.fields.runner_labels, '["claude-agent"]');
  assert.equal(r.summary, r.fields.why);
  assert.match(r.summary, /^claude: idle runner/);
  assert.equal(r.stdout.includes("ghp_supersecrettokenvalue"), false);
  assert.equal(r.stderr.includes("ghp_supersecrettokenvalue"), false);
});

test("the choose script uses the governor's pace and the queued jobs", () => {
  const paced = runChoose({
    runners: [runner("online", false, "claude-agent"), runner("online", false, "grok-agent")].join("\n"),
    pace: { claude: { gap: 1 }, grok: { gap: -2 } },
  });
  assert.equal(paced.status, 0, paced.stderr);
  assert.equal(paced.fields.agent, "grok");
  assert.match(paced.summary, /most budget left/);

  const spread = runChoose({
    runners: [runner("online", false, "claude-agent"), runner("online", false, "grok-agent")].join("\n"),
    runs: [{ id: 7, status: "queued", title: "agent o/widgets #1", jobs: [{ status: "queued", labels: ["claude-agent"] }] }],
  });
  assert.equal(spread.fields.agent, "grok");
  assert.match(spread.summary, /idle runner/);
});

test("a runner list that can't be read falls back to Claude and still exits 0", () => {
  const r = runChoose({ failRunners: "HTTP 500" });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.fields.agent, "claude");
  assert.match(r.fields.why, /runner list couldn't be read/);
  assert.match(r.stdout, /::warning title=choose-agent::/);
  assert.equal(r.summary, r.fields.why);
});

test("a fix round stays with the origin agent and does not need the runner list", () => {
  const r = runChoose({
    failRunners: "should not be called",
    login: "me",
    comments: JSON.stringify({ login: "me", body: "<!-- aiq:origin issue=4 agent=codex model=vendor/m-1:x -->" }) + "\n",
  }, { PR: "4", AIQ_CHOOSE_REPO: "o/widgets" });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.equal(r.fields.agent, "codex");
  assert.equal(r.fields.model, "vendor/m-1:x");
  assert.equal(r.fields.runner_labels, '["codex-agent"]');
  assert.match(r.summary, /fix round stays/);
  assert.equal(r.calls.some((c) => c.includes("actions/runners")), false);
});
