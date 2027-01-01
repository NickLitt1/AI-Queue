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

// Issue #42: board_token reaches the board steps only, never the agent or target-repo code.
function steps(text) {
  return text.split(/\n(?= {6}- name: )/).slice(1).map((s) => ({ name: s.match(/- name: (.*)/)[1], text: s }));
}

test("agent-job.yml: board_token is an optional secret given only to the board steps", () => {
  assert.match(wf, /\n {6}board_token:\n {8}description: [^\n]*\n {8}required: false\n/);
  const using = steps(wf).filter((s) => s.text.includes("secrets.board_token")).map((s) => s.name);
  assert.deepEqual(using, ['"Board: Ready"', '"Board: Running"', '"Board: final column"', '"Board: final column (control runner)"']);
  for (const s of steps(wf).filter((x) => x.text.includes("secrets.board_token"))) {
    // Not with a gh_command wrapper: that runs from the target repo's checkout.
    assert.match(s.text, /GH_TOKEN: \$\{\{ inputs\.gh_command == 'gh' && secrets\.board_token \|\| '' \}\}/);
    // Only AI-Queue's board.mjs runs: no working-directory code, hooks or the agent.
    const run = s.text.slice(s.text.indexOf("run: "));
    assert.equal(run.match(/\bnode\b/g)?.length, 1, s.name);
    assert.match(run, /node "?(\$AIQ_HOME|aiq)\/bin\/board\.mjs"? /, s.name);
    assert.ok(!/setup\.sh|finish\.sh|run-agent|bash /.test(run), s.name);
  }
  // No job-level env carries it.
  assert.ok(!/\n {4}env:[^]*?\n {6}GH_TOKEN: \$\{\{ secrets\.board_token/.test(wf.split(/\n {4}steps:/)[0]));
});

test("agent-job.yml: Result and Track PR use the App token and its bot login", () => {
  for (const name of ["Result", "Track PR"]) {
    const s = steps(wf).find((x) => x.name === name);
    assert.ok(s, name);
    assert.match(s.text, /GH_TOKEN: \$\{\{ steps\.app\.outputs\.token \|\| steps\.broker\.outputs\.token \}\}/, name);
    assert.match(s.text, /AIQ_LOGIN: \$\{\{ steps\.app\.outputs\.app-slug && format\('\{0\}\[bot\]', steps\.app\.outputs\.app-slug\) \|\| steps\.broker\.outputs\.login \|\| '' \}\}/, name);
    assert.ok(!s.text.includes("board_token"), name);
  }
});

test("watch.yml: board_token goes to the PR watcher, auto-merge, the board sweep and the governor step only (all AI-Queue code)", () => {
  const w = readFileSync(new URL("../.github/workflows/watch.yml", import.meta.url), "utf8");
  const using = steps(w).filter((s) => s.text.includes("secrets.board_token")).map((s) => s.name);
  assert.deepEqual(using, ["Watch agent PRs", "Merge cleared PRs", "Move finished items to Done", "Apply the runner governor (aiq-paused labels, board header)"]);
  for (const s of steps(w).filter((x) => x.text.includes("secrets.board_token"))) assert.match(s.text, /node aiq\/bin\/[a-z-]+\.mjs /, s.name);
});

test("control-repo template passes AIQ_BOARD_TOKEN as board_token", () => {
  for (const f of ["agent.yml", "watch.yml"]) {
    const t = readFileSync(new URL(`../template/control-repo/.github/workflows/${f}`, import.meta.url), "utf8");
    assert.match(t, /\n {6}board_token: \$\{\{ secrets\.AIQ_BOARD_TOKEN \}\}/, f);
  }
});

// Issue #43: the final-column step (board_token, not finish's App token) writes Gated until.
test("agent-job.yml: the final-column step writes Gated until from finish's gated_until output", () => {
  const s = steps(wf).find((x) => x.name === '"Board: final column"');
  assert.match(s.text, /GATED_UNTIL: \$\{\{ steps\.finish\.outputs\.gated_until \}\}/);
  assert.match(s.text, /"Time gated"\)\n[^\n]*\^\[0-9\]\{4\}-[^\n]*--date-field "Gated until" --date "\$GATED_UNTIL"/);
  assert.match(s.text, /"Time gated"\)[^]*?--fallback "Blocked,Needs human"/);
  assert.match(s.text, /Blocked\) args\+=\(--fallback "Needs human"\)/);
  assert.match(s.text, /node "\$AIQ_HOME\/bin\/board\.mjs" "\$\{args\[@\]\}"/);
  assert.match(s.text, /--value "\$STATUS" --keep-time-gate\)/);
  // The caller's AIQ_TZ, same clock as the watch sweep. Job env, so finish.mjs sees it too.
  assert.match(wf, /\n {6}AIQ_TZ: \$\{\{ vars\.AIQ_TZ \|\| 'UTC' \}\}\n/);
  // finish never gets the board token, and the date isn't written there.
  const fin = steps(wf).find((x) => x.name === "Result");
  assert.ok(!fin.text.includes("board_token"));
});
