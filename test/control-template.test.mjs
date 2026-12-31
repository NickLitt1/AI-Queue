import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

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
  assert.match(agent, /pick:\n {4}name: Choose agent\n {4}if: \$\{\{ inputs\.model == '' && inputs\.runner_labels == ''/);
  assert.match(agent, /vars\.AIQ_AUTO_DEFAULT == 'true'/);
  assert.match(agent, /runs-on: \$\{\{ fromJSON\(vars\.AIQ_CONTROL_LABELS \|\| '\["aiq-control"\]'\) \}\}/);
  assert.match(agent, /GH_TOKEN: \$\{\{ secrets\.AIQ_BOARD_TOKEN \}\}/);
  assert.match(agent, /needs: pick\n {4}# A skipped choose/);
  assert.equal(chosen({}), "");
  assert.equal(chosen({ agent: "grok" }), "grok");
  assert.equal(chosen({ agent: "auto" }), "claude");
  assert.equal(chosen({ agent: "auto" }, { pick: { outputs: { agent: "grok" } } }), "grok");
  assert.equal(labels({ agent: "auto" }), '["claude-agent"]');
  assert.equal(labels({ agent: "auto" }, { AIQ_RUNNER_LABELS: '["mine"]' }), '["mine"]');
  assert.equal(labels({ agent: "auto" }, {}, { pick: { outputs: { runner_labels: '["grok-agent"]' } } }), '["grok-agent"]');
  assert.equal(labels({ runner_labels: '["big"]', agent: "auto" }, {}, { pick: { outputs: { runner_labels: '["grok-agent"]' } } }), '["big"]');
  assert.equal(labels({ agent: "codex" }), '["codex-agent"]');
});
