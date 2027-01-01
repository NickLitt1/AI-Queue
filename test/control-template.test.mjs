import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { CHOOSE_JOB_NAME, agentFromRunTitle } from "../lib/choose-agent.mjs";

const agent = readFileSync(new URL("../template/control-repo/.github/workflows/agent.yml", import.meta.url), "utf8");
const inputs = agent.slice(agent.indexOf("workflow_dispatch:"), agent.indexOf("\npermissions:"));

const noPick = { pick: { outputs: {} } };

/** Evaluates agent.yml's runner_labels expression (GitHub's && and || work like JavaScript's). */
function labels(given, vars = {}, needs = noPick) {
  const expr = agent.match(/runner_labels: >-\s*\$\{\{([\s\S]*?)\}\}/)[1];
  const inputs = { runner_labels: "", agent: "", model: "", ...given };
  return new Function("inputs", "vars", "needs", "startsWith", "format", `return ${expr.trim().replace(/\n/g, " ")}`)(
    inputs, vars, needs, (s, p) => s.toLowerCase().startsWith(p), (f, x) => f.replace("{0}", x));
}

/** The agent the job runs, after the choose job's output (empty when that job was skipped). */
function chosen(given, needs = noPick) {
  const expr = agent.match(/agent: \$\{\{ (needs\.pick\.outputs\.agent[^}]+) \}\}/)[1];
  const inputs = { agent: "", model: "", ...given };
  return new Function("inputs", "needs", `return ${expr}`)(inputs, needs);
}

test("agent.yml: each agent's jobs go to its own runners, with nothing to configure for a new one", () => {
  assert.equal(labels({}), '["claude-agent"]');
  assert.equal(labels({ agent: "claude", model: "opus" }), '["claude-agent"]');
  assert.equal(labels({ agent: "codex" }, { AIQ_RUNNER_LABELS: '["mine"]' }), '["codex-agent"]');
  for (const g of [{ agent: "grok" }, { model: "grok" }, { model: "grok-4.7" }]) {
    assert.equal(labels(g), '["grok-agent"]');
    assert.equal(labels(g, { AIQ_GROK_RUNNER_LABELS: '["g"]' }), '["g"]');
  }
});

test("agent.yml: a dispatch can pin one job to more runner labels; empty keeps AIQ_RUNNER_LABELS", () => {
  assert.match(inputs, /\n {6}runner_labels:\n(?: {8}.*\n)*? {8}required: false\n {8}type: string\n/);
  assert.equal(labels({ runner_labels: '["big"]', agent: "codex" }), '["big"]');
  assert.equal(labels({}, { AIQ_RUNNER_LABELS: '["mine"]' }), '["mine"]');
});

test("agent.yml: stays within GitHub's workflow_dispatch input cap", () => {
  const names = [...inputs.matchAll(/\n {6}([a-z_]+):\n/g)].map((m) => m[1]);
  assert.ok(names.includes("runner_labels"));
  assert.ok(!names.includes("auto"));
  assert.ok(names.length <= 10, `workflow_dispatch has ${names.length} inputs: ${names.join(", ")}`);
});

test("agent.yml: auto picks on the control runner; a named agent, model or runner_labels is unchanged", () => {
  assert.match(agent, /name: Choose agent \[agent=\$\{\{ inputs\.agent \|\| \(vars\.AIQ_AUTO_DEFAULT == 'true' && 'auto' \|\| 'claude'\) \}\}\]\n {4}if: \$\{\{ inputs\.model == '' && inputs\.runner_labels == ''/);
  assert.match(agent, /vars\.AIQ_AUTO_DEFAULT == 'true'/);
  assert.match(agent, /concurrency:\n {6}group: aiq-choose\n {6}cancel-in-progress: false\n {6}queue: max\n/);
  assert.match(agent, /runs-on: \$\{\{ fromJSON\(vars\.AIQ_CONTROL_LABELS \|\| '\["aiq-control"\]'\) \}\}/);
  assert.match(agent, /GH_TOKEN: \$\{\{ secrets\.AIQ_BOARD_TOKEN \}\}/);
  assert.match(agent, /needs: \[pick, reject\]\n {4}# A skipped choose/);
  assert.match(agent, /inputs\.agent == 'auto' && inputs\.runner_labels != ''/);
  assert.match(agent, /needs\.reject\.result != 'failure'/);
  assert.equal(chosen({}), "");
  assert.equal(chosen({ agent: "grok" }), "grok");
  assert.equal(chosen({ agent: "auto" }), "claude");
  assert.equal(chosen({ agent: "auto", model: "grok-4" }), "");
  assert.equal(chosen({ agent: "grok", model: "grok-4" }), "grok");
  assert.equal(chosen({ agent: "auto" }, { pick: { outputs: { agent: "grok" } } }), "grok");
  assert.equal(labels({ agent: "auto" }), '["claude-agent"]');
  assert.equal(labels({ agent: "auto" }, { AIQ_RUNNER_LABELS: '["mine"]' }), '["mine"]');
  assert.equal(labels({ agent: "auto" }, {}, { pick: { outputs: { runner_labels: '["grok-agent"]' } } }), '["grok-agent"]');
  assert.equal(labels({ runner_labels: '["big"]', agent: "auto" }, {}, { pick: { outputs: { runner_labels: '["grok-agent"]' } } }), '["big"]');
  assert.equal(labels({ agent: "auto", model: "grok-4" }), '["grok-agent"]');
  assert.equal(labels({ agent: "auto", model: "grok-4" }, { AIQ_GROK_RUNNER_LABELS: '["g"]' }), '["g"]');
  assert.equal(labels({ agent: "auto", model: "opus" }), '["claude-agent"]');
  assert.equal(labels({ model: "grok-4" }), '["grok-agent"]');
  assert.equal(labels({ agent: "codex" }), '["codex-agent"]');
  const nameExpr = agent.match(/name: Choose agent \[agent=\$\{\{([^}]+)\}\}\]/)[1];
  const name = (given, vars = {}) => `Choose agent [agent=${new Function("inputs", "vars", `return ${nameExpr}`)({ agent: "", ...given }, vars)}]`;
  assert.equal(CHOOSE_JOB_NAME.test(name({ agent: "claude" })), true);
  assert.equal(name({ agent: "claude" }).match(CHOOSE_JOB_NAME)[1], "claude");
  assert.equal(name({ agent: "auto" }).match(CHOOSE_JOB_NAME)[1], "auto");
  assert.equal(name({}).match(CHOOSE_JOB_NAME)[1], "claude");
  assert.equal(name({}, { AIQ_AUTO_DEFAULT: "true" }).match(CHOOSE_JOB_NAME)[1], "auto");
});

test("agent.yml: the run name carries the agent a skipped choose job will use", () => {
  // A skipped job's name is left as the raw expression, so the queue reads the run name instead.
  const runLine = agent.split("\n").find((l) => l.startsWith("run-name:"));
  const expr = runLine.match(/format\(' \[agent=\{0\}\]', (.+?)\) \}\}\$\{\{ inputs\.job_id /)[1];
  const held = (given, vars = {}) => new Function("inputs", "vars", "startsWith", `return ${expr}`)(
    { agent: "", model: "", runner_labels: "", ...given }, vars, (s, p) => String(s).startsWith(p));
  const title = (given, vars) => `agent o/widgets #1 [agent=${held(given, vars)}]`;
  assert.equal(held({ agent: "claude" }), "claude");
  assert.equal(held({ agent: "claude", model: "grok-4" }), "claude");
  assert.equal(held({ agent: "grok", model: "opus" }), "grok");
  assert.equal(held({ agent: "codex" }), "codex");
  assert.equal(held({ agent: "auto" }), "auto");
  assert.equal(held({}), "claude");
  assert.equal(held({}, { AIQ_AUTO_DEFAULT: "true" }), "auto");
  // An empty agent with a grok model uses the Grok runners, so the run name says grok.
  assert.equal(held({ model: "grok-4" }), "grok");
  assert.equal(held({ agent: "auto", model: "grok-4" }), "grok");
  assert.equal(held({ agent: "auto", model: "opus" }), "claude");
  assert.equal(held({ agent: "", model: "opus" }), "claude");
  assert.equal(agentFromRunTitle(title({ model: "grok-4" })), "grok");
  assert.equal(agentFromRunTitle(`agent o/widgets #1 [job] [agent=${held({ agent: "claude", model: "grok-4" })}]`), "claude");
  assert.equal(agentFromRunTitle("agent o/widgets [agent=claude] [agent=grok]"), "grok");
});

test("agent.yml: the run title still ends in the job id, which is how callers find their run", () => {
  const line = agent.split("\n").find((l) => l.startsWith("run-name:"));
  assert.ok(line.endsWith("${{ inputs.job_id && format(' [{0}]', inputs.job_id) || '' }}\""), line);
  assert.ok(line.indexOf("[agent={0}]") < line.indexOf("inputs.job_id"));
  assert.equal(agentFromRunTitle("ship o/widgets #12 [agent=grok] [aiq-ship-12-g1]"), "grok");
});
