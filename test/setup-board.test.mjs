import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const script = path.join(path.dirname(here), "bin/setup-board.mjs");

function run(projects, ...args) {
  const state = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "aiq-sb-")), "s.json");
  fs.writeFileSync(state, JSON.stringify({ projects, calls: [] }));
  const r = spawnSync("node", [script, ...args], {
    encoding: "utf8",
    env: { ...process.env, FAKE_GH_STATE: state, AIQ_GH: `node ${path.join(here, "fake-gh.mjs")}` },
  });
  return { ...r, state: JSON.parse(fs.readFileSync(state, "utf8")) };
}

test("--create makes the project and the Agent field, links the repo, prints the number last", () => {
  const r = run([], "--owner", "o", "--create", "AI Queue", "--link-repo", "o/ops");
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim().split("\n").at(-1), "7");
  const field = r.state.projects[0].fields[0];
  assert.equal(field.name, "Agent");
  assert.deepEqual(field.options.map((o) => o.name), ["Ready", "Running", "In review", "Needs human", "Time gated", "Done", "Failed", "Blocked"]);
  assert.deepEqual(r.state.projects[0].fields[1], { name: "Gated until", type: "ProjectV2Field", dataType: "DATE" });
  assert.ok(r.state.calls.some((c) => c.startsWith("project link 7")));
});

test("--create reuses an open project with the same title and doesn't re-add the field", () => {
  const cols = ["Ready", "Running", "In review", "Needs human", "Time gated", "Done", "Failed", "Blocked"].map((name) => ({ name }));
  const gate = { name: "Gated until", type: "ProjectV2Field", dataType: "DATE" };
  const r = run([{ number: 3, title: "AI Queue", closed: false, fields: [{ name: "Agent", type: "ProjectV2SingleSelectField", options: cols }, gate] }], "--owner", "o", "--create", "AI Queue");
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim().split("\n").at(-1), "3");
  assert.ok(!r.state.calls.some((c) => c.startsWith("project create") || c.startsWith("project field-create")));
});

test("an existing field missing columns is reported, never rewritten", () => {
  const r = run([{ number: 2, title: "x", closed: false, fields: [{ name: "Agent", type: "ProjectV2SingleSelectField", options: [{ name: "Done" }] }] }], "--owner", "o", "--number", "2");
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /lacks: Ready, Running, In review, Needs human, Time gated, Failed, Blocked/);
  assert.ok(!r.state.calls.some((c) => c.startsWith("project field-create") && !c.includes("Gated until")));
});

test("a board set up before Time gated gets the Gated until Date field added; its Agent options are untouched", () => {
  const cols = ["Ready", "Running", "In review", "Needs human", "Done", "Failed"].map((name) => ({ name }));
  const r = run([{ number: 2, title: "x", closed: false, fields: [{ name: "Agent", type: "ProjectV2SingleSelectField", options: cols }] }], "--owner", "o", "--number", "2");
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /lacks: Time gated, Blocked/);
  assert.match(r.stdout, /added Date field Gated until/);
  assert.deepEqual(r.state.projects[0].fields[0].options, cols, "Agent options not rewritten");
  assert.equal(r.state.calls.filter((c) => c.startsWith("project field-create")).length, 1);
});

test("a non-single-select field with the name fails", () => {
  const r = run([{ number: 2, title: "x", closed: false, fields: [{ name: "Agent", type: "ProjectV2Field" }] }], "--owner", "o", "--number", "2");
  assert.equal(r.status, 1);
  assert.match(r.stderr, /not single-select/);
});

test("needs exactly one of --number / --create", () => {
  assert.equal(run([], "--owner", "o").status, 1);
  assert.equal(run([], "--owner", "o", "--number", "1", "--create", "t").status, 1);
});

// Issue #43: Blocked is added at the end, so existing option values are never touched.
test("COLUMNS adds Blocked after the columns boards already have", async () => {
  const src = fs.readFileSync(script, "utf8");
  const cols = JSON.parse(src.match(/export const COLUMNS = (\[[^\]]*\])/)[1]);
  assert.deepEqual(cols.slice(0, 7), ["Ready", "Running", "In review", "Needs human", "Time gated", "Done", "Failed"]);
  assert.equal(cols.at(-1), "Blocked");
});

test("a board from before Blocked is told to add it; its options are untouched", () => {
  const cols = ["Ready", "Running", "In review", "Needs human", "Time gated", "Done", "Failed"].map((name) => ({ name }));
  const gate = { name: "Gated until", type: "ProjectV2Field", dataType: "DATE" };
  const r = run([{ number: 3, title: "x", closed: false, fields: [{ name: "Agent", type: "ProjectV2SingleSelectField", options: cols }, gate] }], "--owner", "o", "--number", "3");
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /WARNING field Agent lacks: Blocked\./);
  assert.deepEqual(r.state.projects[0].fields[0].options, cols);
  assert.ok(!r.state.calls.some((c) => c.startsWith("project field-create")));
});
