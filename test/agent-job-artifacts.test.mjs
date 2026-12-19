import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const wf = readFileSync(new URL("../.github/workflows/agent-job.yml", import.meta.url), "utf8");

// Each `uses: actions/upload-artifact` step, as the text from its `- name:` to the next step.
function uploadSteps() {
  const steps = wf.split(/\n(?= {6}- name: )/);
  return steps.filter((s) => /uses: actions\/upload-artifact@/.test(s));
}

test("agent-job.yml: an artifact upload never fails the run (owner's storage quota spent, 2026-12-19)", () => {
  const uploads = uploadSteps();
  assert.ok(uploads.length >= 1, "expected the transcript upload step");
  for (const s of uploads) {
    assert.match(s, /\n {8}if: always\(\)\n/, s.split("\n")[0]);
    assert.match(s, /\n {8}continue-on-error: true\n/, s.split("\n")[0]);
  }
});

test("agent-job.yml: the board's final column still runs after the upload, from finish's status", () => {
  const board = wf.slice(wf.indexOf('- name: "Board: final column"'));
  assert.ok(wf.indexOf("- name: Upload transcript") < wf.indexOf('- name: "Board: final column"'));
  assert.match(board, /\n {8}if: always\(\) && /);
  assert.match(board, /STATUS: \$\{\{ steps\.finish\.outputs\.status \|\| 'Failed' \}\}/);
});
