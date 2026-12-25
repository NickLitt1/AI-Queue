import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const agent = readFileSync(new URL("../template/control-repo/.github/workflows/agent.yml", import.meta.url), "utf8");
const inputs = agent.slice(agent.indexOf("workflow_dispatch:"), agent.indexOf("\npermissions:"));

test("agent.yml: a dispatch can pin one job to more runner labels; empty keeps AIQ_RUNNER_LABELS", () => {
  assert.match(inputs, /\n {6}runner_labels:\n(?: {8}.*\n)*? {8}required: false\n {8}type: string\n/);
  assert.match(agent, /runner_labels: \$\{\{ inputs\.runner_labels \|\| inputs\.model == 'grok' && \(vars\.AIQ_GROK_RUNNER_LABELS \|\| '\[\"grok-agent\"\]'\) \|\| vars\.AIQ_RUNNER_LABELS \|\| '\["claude-agent"\]' \}\}/);
});

test("agent.yml: stays within GitHub's workflow_dispatch input cap", () => {
  const names = [...inputs.matchAll(/\n {6}([a-z_]+):\n/g)].map((m) => m[1]);
  assert.ok(names.includes("runner_labels"));
  assert.ok(names.length <= 10, `workflow_dispatch has ${names.length} inputs: ${names.join(", ")}`);
});
