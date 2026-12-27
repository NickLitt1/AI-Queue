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
  const extra = typeof args[0] === "object" ? args.shift() : {};
  const state = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "aiq-sb-")), "s.json");
  fs.writeFileSync(state, JSON.stringify({ projects, calls: [], ...extra }));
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

const ALL = ["Ready", "Running", "In review", "Needs human", "Time gated", "Done", "Failed", "Blocked"];
const GATE = { name: "Gated until", type: "ProjectV2Field", dataType: "DATE" };
const opt = (id, name, color = "GRAY", description = "") => ({ id, name, color, description });

// Issue #49: missing columns are appended; existing options go back with their ids, values stay.
test("missing columns are appended; existing options go back unchanged, in order, with their ids", () => {
  const old = [opt("O_r", "Ready", "BLUE", "to do"), opt("O_d", "Done", "GREEN"), opt("O_x", "Parked", "RED", "mine")];
  const items = Array.from({ length: 150 }, (_, i) => ({ id: `I_${i}`, values: i % 3 === 2 ? {} : { Agent: i % 3 ? "O_d" : "O_r" } }));
  const r = run([{ number: 2, title: "x", closed: false, fields: [{ name: "Agent", type: "ProjectV2SingleSelectField", options: old }, GATE], items }], "--owner", "o", "--number", "2");
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /added to field Agent: Running, In review, Needs human, Time gated, Failed, Blocked \(150 item values unchanged\)/);
  const upd = r.state.graphql.filter((g) => g.query.includes("updateProjectV2Field("));
  assert.equal(upd.length, 1);
  const sent = upd[0].variables.input.singleSelectOptions;
  assert.deepEqual(sent.slice(0, 3), old, "existing options sent back as they were");
  assert.deepEqual(sent.slice(3), ["Running", "In review", "Needs human", "Time gated", "Failed", "Blocked"].map((name) => ({ name, color: sent.find((o) => o.name === name).color, description: "" })));
  assert.ok(sent.slice(3).every((o) => !("id" in o) && /^[A-Z]+$/.test(o.color)));
  assert.deepEqual(r.state.projects[0].items, items, "every value kept");
  // The snapshot read 2 pages before and 2 after.
  assert.equal(r.state.graphql.filter((g) => g.query.includes("items(")).length, 4);
  assert.ok(!r.state.graphql.some((g) => /ItemFieldValue/.test(g.query)), "nothing restored");
});

test("nothing is changed when the field has every column", () => {
  const cols = ALL.map((name, i) => opt(`O_${i}`, name));
  const r = run([{ number: 3, title: "x", closed: false, fields: [{ name: "Agent", type: "ProjectV2SingleSelectField", options: cols }, GATE] }], "--owner", "o", "--number", "3");
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /field Agent has every column/);
  assert.ok(!(r.state.graphql ?? []).some((g) => g.query.includes("mutation")));
  assert.ok(!r.state.calls.some((c) => c.startsWith("project field-create")));
});

test("a value changed by the update is restored by option name and the run exits non-zero", () => {
  const cols = ALL.slice(0, 7).map((name, i) => opt(`O_${i}`, name));
  const items = [{ id: "I_a", values: { Agent: "O_5" } }, { id: "I_b", values: { Agent: "O_0" } }, { id: "I_c", values: {} }];
  const r2 = run([{ number: 3, title: "x", closed: false, fields: [{ name: "Agent", type: "ProjectV2SingleSelectField", options: cols }, GATE], items }],
    { changeAfterUpdate: { I_a: "Blocked", I_c: "Ready" } }, "--owner", "o", "--number", "3");
  assert.equal(r2.status, 1);
  assert.match(r2.stderr, /changed 2 of 3 item values/);
  assert.match(r2.stderr, /I_a: Done -> Blocked \(restored\)/);
  assert.match(r2.stderr, /I_c: \(none\) -> Ready \(restored\)/);
  assert.deepEqual(r2.state.projects[0].items, items, "restored from the snapshot");
  assert.equal(r2.state.graphql.filter((g) => g.query.includes("updateProjectV2ItemFieldValue(")).length, 1);
  assert.equal(r2.state.graphql.filter((g) => g.query.includes("clearProjectV2ItemFieldValue(")).length, 1);
});

test("--dry-run prints the columns it would add and makes no mutation", () => {
  const cols = ["Ready", "Running", "In review", "Needs human", "Done", "Failed"].map((name, i) => opt(`O_${i}`, name));
  const r = run([{ number: 2, title: "x", closed: false, fields: [{ name: "Agent", type: "ProjectV2SingleSelectField", options: cols }] }], "--owner", "o", "--number", "2", "--dry-run");
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /would add to field Agent: Time gated, Blocked/);
  assert.match(r.stdout, /would add Date field Gated until/);
  assert.ok(!(r.state.graphql ?? []).some((g) => g.query.includes("mutation")));
  assert.ok(!r.state.calls.some((c) => c.startsWith("project field-create") || c.startsWith("project link")));
  assert.deepEqual(r.state.projects[0].fields[0].options, cols);
});

test("a board set up before Time gated gets the Gated until Date field and the missing columns", () => {
  const cols = ["Ready", "Running", "In review", "Needs human", "Done", "Failed"].map((name, i) => opt(`O_${i}`, name));
  const r = run([{ number: 2, title: "x", closed: false, fields: [{ name: "Agent", type: "ProjectV2SingleSelectField", options: cols }] }], "--owner", "o", "--number", "2");
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /added to field Agent: Time gated, Blocked/);
  assert.match(r.stdout, /added Date field Gated until/);
  assert.deepEqual(r.state.projects[0].fields[0].options.slice(0, 6), cols, "existing options untouched");
  assert.deepEqual(r.state.projects[0].fields[0].options.map((o) => o.name), [...cols.map((o) => o.name), "Time gated", "Blocked"]);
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

test("a board from before Blocked gets Blocked appended after its options", () => {
  const cols = ["Ready", "Running", "In review", "Needs human", "Time gated", "Done", "Failed"].map((name, i) => opt(`O_${i}`, name));
  const r = run([{ number: 3, title: "x", closed: false, fields: [{ name: "Agent", type: "ProjectV2SingleSelectField", options: cols }, GATE] }], "--owner", "o", "--number", "3");
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /added to field Agent: Blocked /);
  assert.doesNotMatch(r.stdout + r.stderr, /WARNING|clear every/);
  assert.deepEqual(r.state.projects[0].fields[0].options.slice(0, 7), cols);
  assert.equal(r.state.projects[0].fields[0].options[7].name, "Blocked");
  assert.ok(!r.state.calls.some((c) => c.startsWith("project field-create")));
});
