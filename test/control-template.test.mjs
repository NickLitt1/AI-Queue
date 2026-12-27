import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const agent = readFileSync(new URL("../template/control-repo/.github/workflows/agent.yml", import.meta.url), "utf8");
const inputs = agent.slice(agent.indexOf("workflow_dispatch:"), agent.indexOf("\npermissions:"));

/** Evaluates agent.yml's runner_labels expression (GitHub's && and || work like JavaScript's). */
function labels(given, vars = {}) {
  const expr = agent.match(/runner_labels: >-\s*\$\{\{([\s\S]*?)\}\}/)[1];
  const inputs = { runner_labels: "", agent: "", model: "", ...given };
  return new Function("inputs", "vars", "startsWith", "format", `return ${expr.trim().replace(/\n/g, " ")}`)(
    inputs, vars, (s, p) => s.toLowerCase().startsWith(p), (f, x) => f.replace("{0}", x));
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
  assert.ok(names.length <= 10, `workflow_dispatch has ${names.length} inputs: ${names.join(", ")}`);
});
