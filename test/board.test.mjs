import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const script = path.join(path.dirname(here), "bin/board.mjs");

test("failed gh call emits a warning annotation and exits 1", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aiq-board-"));
  const stub = path.join(dir, "stub.mjs");
  fs.writeFileSync(stub, "console.error('boom'); process.exit(1);\n");
  const r = spawnSync("node", [script, "--owner", "o", "--project", "1", "--url", "https://x/y/issues/1", "--value", "Done"], {
    encoding: "utf8",
    env: { ...process.env, AIQ_GH: `node ${stub}` },
  });
  assert.equal(r.status, 1);
  assert.match(r.stdout, /^::warning title=Board update failed::.*boom/m);
});

test("failed update appends the reason to the step summary", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aiq-board-"));
  const stub = path.join(dir, "stub.mjs");
  const summary = path.join(dir, "summary.md");
  fs.writeFileSync(stub, "console.error('pass --repo <owner>/<name>'); process.exit(1);\n");
  const r = spawnSync("node", [script, "--owner", "o", "--project", "1", "--url", "https://x/y/issues/1", "--value", "Done"], {
    encoding: "utf8",
    env: { ...process.env, AIQ_GH: `node ${stub}`, GITHUB_STEP_SUMMARY: summary },
  });
  assert.equal(r.status, 1);
  // Indented code block: a plain summary line would lose `<owner>/<name>` when GitHub renders Markdown.
  assert.equal(
    fs.readFileSync(summary, "utf8"),
    "Board not updated:\n\n    gh project view failed: exit 1: pass --repo <owner>/<name>\n",
  );
});

test("finish names an expired Claude login instead of a bare failure", async () => {
  const { spawnSync } = await import("node:child_process");
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aiq-finish-"));
  const res = path.join(dir, "result.json");
  const out = path.join(dir, "out");
  fs.writeFileSync(res, JSON.stringify({ type: "result", subtype: "success", result: "Failed to authenticate: this login reached its time limit. Run `claude auth login`" }));
  const run = (args) => { fs.writeFileSync(out, ""); spawnSync("node", [path.join(root, "bin/finish.mjs"), ...args], { env: { ...process.env, GITHUB_OUTPUT: out, GITHUB_STEP_SUMMARY: path.join(dir, "s") } }); return fs.readFileSync(out, "utf8"); };
  let o = run(["--exit", "0", "--result", res]);
  assert.match(o, /status=Failed/);
  assert.match(o, /reason=Claude is not logged in/);
  o = run(["--exit", "3", "--result", path.join(dir, "missing.json")]);
  assert.match(o, /reason=Claude is not logged in/);
});

// Issue #43: the final-column step writes Gated until for a Time gated run, and a board without the
// newer columns or the date field still gets a column (never stays Running).
const COLS = ["Ready", "Running", "In review", "Needs human", "Time gated", "Done", "Failed", "Blocked"];
function board(cols, extraFields, args, extraState = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aiq-board-"));
  const state = path.join(dir, "s.json");
  const agent = { id: "F_agent", name: "Agent", type: "ProjectV2SingleSelectField", options: cols.map((name) => ({ id: `O_${name}`, name })) };
  fs.writeFileSync(state, JSON.stringify({ projects: [{ number: 3, fields: [agent, ...extraFields] }], calls: [], ...extraState }));
  const r = spawnSync("node", [script, "--owner", "o", "--project", "3", "--url", extraState.url ?? "https://github.com/o/r/issues/1", ...args], {
    encoding: "utf8",
    env: { ...process.env, FAKE_GH_STATE: state, AIQ_GH: `node ${path.join(here, "fake-gh.mjs")}`, GITHUB_STEP_SUMMARY: "" },
  });
  const raw = JSON.parse(fs.readFileSync(state, "utf8")).calls;
  const calls = raw.filter((c) => c.startsWith("project item-edit"));
  return { ...r, calls, raw };
}
const GATE = { id: "F_gate", name: "Gated until", type: "ProjectV2Field", dataType: "DATE" };

test("--date writes Gated until before the column", () => {
  const r = board(COLS, [GATE], ["--value", "Time gated", "--date-field", "Gated until", "--date", "2027-01-01", "--fallback", "Blocked,Needs human"]);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.equal(r.calls.length, 2);
  assert.match(r.calls[0], /--field-id F_gate --date 2027-01-01$/);
  assert.match(r.calls[1], /--single-select-option-id O_Time gated$/);
});

test("a bad date, a missing date field or a refused date write falls back to the next column", () => {
  let r = board(COLS, [GATE], ["--value", "Time gated", "--date", "2027-02-30", "--fallback", "Blocked,Needs human"]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.calls.map((c) => c.split(" ").at(-1)), ["O_Blocked"]);
  assert.match(r.stdout, /::warning title=Board date not set::.*not a YYYY-MM-DD date/);
  r = board(COLS, [], ["--value", "Time gated", "--date", "2027-01-01", "--fallback", "Blocked,Needs human"]);
  assert.deepEqual(r.calls.map((c) => c.split(" ").at(-1)), ["O_Blocked"]);
  r = board(COLS, [GATE], ["--value", "Time gated", "--date", "2027-01-01", "--fallback", "Blocked,Needs human"], { failDate: true });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.calls.at(-1).split(" ").at(-1), "O_Blocked");
});

test("a board without Blocked gets the fallback; without a fallback it still fails loudly", () => {
  const old = COLS.filter((c) => c !== "Blocked");
  let r = board(old, [GATE], ["--value", "Blocked", "--fallback", "Needs human"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.calls[0], /O_Needs human$/);
  assert.match(r.stdout, /::warning title=Board column missing::.*no option "Blocked"/);
  r = board(old, [GATE], ["--value", "Time gated", "--date", "2027-01-01", "--fallback", "Blocked,Needs human"], { failDate: true });
  assert.match(r.calls.at(-1), /O_Needs human$/, "first fallback the board has");
  r = board(old, [GATE], ["--value", "Blocked"]);
  assert.equal(r.status, 1);
  assert.deepEqual(r.calls, []);
});

const ITEM = "https://github.com/o/r/issues/1";

test("--keep-time-gate leaves a shut gate in Time gated and does not write the result column", () => {
  let r = board(COLS, [GATE], ["--value", "Done", "--keep-time-gate"], { items: [{ url: ITEM, column: "Time gated", gate: "2999-01-01" }] });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.deepEqual(r.calls, []);
  assert.ok(!r.raw.some((c) => c.startsWith("project item-")), r.raw.join("\n"));
  assert.match(r.stdout, /keeping Agent=Time gated until 2999-01-01 \(not Done\)/);

  // The job has usually written Running already. Put the column back; leave the date.
  r = board(COLS, [GATE], ["--value", "Failed", "--keep-time-gate"], { items: [{ url: ITEM, column: "Running", gate: "2999-06-01" }] });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.equal(r.calls.length, 1);
  assert.match(r.calls[0], /--single-select-option-id O_Time gated$/);
  assert.ok(!r.calls.some((c) => c.includes("--date")), r.calls.join("\n"));
  assert.match(r.stdout, /still ahead; Agent=Time gated instead of Failed/);
});

test("--keep-time-gate does not apply once the date has arrived, or when the run itself sets Time gated", () => {
  let r = board(COLS, [GATE], ["--value", "Done", "--keep-time-gate"], { items: [{ url: ITEM, column: "Time gated", gate: "2001-01-01" }] });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.calls.map((c) => c.split(" ").at(-1)), ["O_Done"]);
  r = board(COLS, [GATE], ["--value", "Done", "--keep-time-gate"], { items: [{ url: ITEM, column: "Running" }] });
  assert.deepEqual(r.calls.map((c) => c.split(" ").at(-1)), ["O_Done"], "no date: not a gate");
  r = board(COLS, [GATE], ["--value", "Done", "--keep-time-gate"]);
  assert.deepEqual(r.calls.map((c) => c.split(" ").at(-1)), ["O_Done"], "not on the board");
  const pr = "https://github.com/o/r/pull/9";
  r = board(COLS, [GATE], ["--value", "Done", "--keep-time-gate"], { url: pr, items: [{ url: pr, column: "Time gated", gate: "2999-01-01" }] });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.match(r.raw.find((c) => c.startsWith("api graphql")) ?? "", /on PullRequest/);
  assert.deepEqual(r.calls, [], "a pull request item is found the same way");
  // A new gated-until= still writes its date, over a gate that was already shut-until later.
  r = board(COLS, [GATE], ["--value", "Time gated", "--date", "2999-02-02", "--keep-time-gate", "--fallback", "Blocked,Needs human"], { items: [{ url: ITEM, column: "Time gated", gate: "2999-01-01" }] });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.calls[0], /--date 2999-02-02$/);
  assert.match(r.calls[1], /O_Time gated$/);
});

test("--keep-time-gate judges the date in --tz, not a fixed zone", () => {
  const ymd = (zone) => new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  const utc = ymd("UTC");
  const ahead = ymd("Pacific/Kiritimati");
  // UTC+14 and UTC-12 are never the same civil date, so one of them differs from UTC.
  const later = ahead > utc;
  const zone = later ? "Pacific/Kiritimati" : "Etc/GMT+12";
  const gate = later ? ahead : utc;
  const shut = board(COLS, [GATE], ["--value", "Done", "--keep-time-gate", "--tz", later ? "UTC" : zone], { items: [{ url: ITEM, column: "Running", gate }] });
  assert.equal(shut.status, 0, shut.stderr);
  assert.match(shut.calls[0], /O_Time gated$/, `${zone} vs UTC`);
  const open = board(COLS, [GATE], ["--value", "Done", "--keep-time-gate", "--tz", later ? zone : "UTC"], { items: [{ url: ITEM, column: "Running", gate }] });
  assert.deepEqual(open.calls.map((c) => c.split(" ").at(-1)), ["O_Done"], "the gate's own day is open");
});

test("--keep-time-gate with a failed read, or no Time gated column, still sets the result", () => {
  let r = board(COLS, [GATE], ["--value", "Done", "--keep-time-gate"], { failGraphql: true, items: [{ url: ITEM, column: "Time gated", gate: "2999-01-01" }] });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /::warning title=Board gate not read::/);
  assert.deepEqual(r.calls.map((c) => c.split(" ").at(-1)), ["O_Done"]);
  const old = COLS.filter((c) => c !== "Time gated");
  r = board(old, [GATE], ["--value", "Done", "--keep-time-gate"], { items: [{ url: ITEM, column: "Running", gate: "2999-01-01" }] });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /::warning title=Board column missing::.*no option "Time gated"/);
  assert.deepEqual(r.calls.map((c) => c.split(" ").at(-1)), ["O_Done"]);
});

test("finish outputs gated_until for a Time gated run only", () => {
  const root = path.dirname(here);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aiq-finish-"));
  const res = path.join(dir, "result.json");
  const out = path.join(dir, "out");
  const run = (text) => {
    fs.writeFileSync(res, JSON.stringify({ type: "result", subtype: "success", is_error: false, result: text }));
    fs.writeFileSync(out, "");
    spawnSync("node", [path.join(root, "bin/finish.mjs"), "--exit", "0", "--result", res], {
      env: { ...process.env, GITHUB_OUTPUT: out, GITHUB_STEP_SUMMARY: path.join(dir, "s") },
    });
    return fs.readFileSync(out, "utf8");
  };
  let o = run("RESULT: BLOCKED hold gated-until=2999-01-01");
  assert.match(o, /^status=Time gated$/m);
  assert.match(o, /^gated_until=2999-01-01$/m);
  o = run("RESULT: BLOCKED hold gated-until=2001-01-01");
  assert.match(o, /^status=Blocked$/m);
  assert.match(o, /^gated_until=$/m);
  o = run("RESULT: BLOCKED needs-human=go gated-until=2999-01-01");
  assert.match(o, /^status=Needs human$/m);
  assert.match(o, /^gated_until=$/m);
});
