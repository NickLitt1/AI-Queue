import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { decideStatus, formatEvent, guard, isCalendarDate, parseHumanCategories, isHumanCategory, parseResultLine, redact, fmtDuration, plural, today } from "../lib/stream-format.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.dirname(here);

test("redact masks token shapes and URL passwords", () => {
  assert.equal(redact("x ghp_abcdefghijklmnopqrstuvwxyz0123456789 y"), "x [REDACTED:github-token] y");
  assert.equal(redact("github_pat_11ABCDEFG0123456789_abcdefghijklmnop"), "[REDACTED:github-token]");
  assert.equal(redact("sk-ant-api03-abcdefghijklmnopqrstuvwxyz"), "[REDACTED:api-key]");
  assert.equal(redact("postgresql://app:s3cret@ep-x.db.example/db"), "postgresql://app:[REDACTED]@ep-x.db.example/db");
  assert.equal(redact("Authorization: Bearer abcdefghijklmnopqrstuvwxyz012345"), "Authorization: Bearer [REDACTED]");
  assert.equal(redact("https://github.com/o/r/pull/1"), "https://github.com/o/r/pull/1");
});

test("guard: no printed line can start a workflow command", () => {
  for (const line of guard("::add-mask::x\n  ::stop-commands::y\nok").split("\n")) {
    assert.ok(!line.trimStart().startsWith("::"), line);
  }
});

test("tool results are capped and guarded", () => {
  const ev = { type: "user", message: { content: [{ type: "tool_result", content: Array.from({ length: 10 }, (_, i) => `l${i}`).join("\n") }] } };
  const out = formatEvent(ev, { maxResultLines: 3 }).split("\n");
  assert.equal(out.length, 4);
  assert.match(out[3], /7 more line/);
  assert.ok(out.every((l) => !l.startsWith("::") && !l.startsWith(" ")));
});

test("long tool-result lines are cut with a marker; short ones and prose are not", () => {
  const long = "x".repeat(1000);
  const ev = { type: "user", message: { content: [{ type: "tool_result", content: `short\n${long}` }] } };
  const out = formatEvent(ev, { maxLineChars: 300 }).split("\n");
  assert.equal(out[0], "┆ short");
  assert.equal(out[1], "┆ " + "x".repeat(300) + "… (+700 chars)");
  assert.ok(out.every((l) => l.startsWith("┆ ")));
  const prose = { type: "assistant", message: { content: [{ type: "text", text: long }] } };
  assert.equal(formatEvent(prose, { maxLineChars: 300 }).length, long.length + 2);
});

test("guard still prefixes every line of a cut result", () => {
  const ev = { type: "user", message: { content: [{ type: "tool_result", is_error: true, content: "::a\n" + "y".repeat(50) + "\n::b" }] } };
  const out = formatEvent(ev, { maxLineChars: 10 }).split("\n");
  assert.equal(out.length, 3);
  assert.ok(out.every((l) => l.startsWith("✗ ")));
});

test("parseResultLine takes the last RESULT line and the needs-human marker", () => {
  assert.equal(parseResultLine("no result"), null);
  const r = parseResultLine("RESULT: FAIL first\n**RESULT: BLOCKED prod write needs-human=prod-write**");
  assert.equal(r.verdict, "BLOCKED");
  assert.equal(r.needsHuman, "prod-write");
  assert.equal(parseResultLine("RESULT: BLOCKED x needs-Nick=go").needsHuman, "go");
});

test("parseResultLine reads a gated-until= date", () => {
  assert.equal(parseResultLine("RESULT: BLOCKED hold gated-until=2027-01-01").gatedUntil, "2027-01-01");
  assert.equal(parseResultLine("**RESULT: BLOCKED hold gated-until=2027-01-01.**").gatedUntil, "2027-01-01");
  assert.equal(parseResultLine("RESULT: BLOCKED hold").gatedUntil, null);
  assert.equal(parseResultLine("RESULT: BLOCKED hold gated-until=soon").gatedUntil, null);
  assert.equal(parseResultLine("RESULT: BLOCKED hold gated-until=2027-01-011").gatedUntil, null);
});

// Issue #43: Needs human only when the run asks for it.
test("decideStatus: BLOCKED goes to Blocked, Time gated with a future gated-until, Needs human when tagged", () => {
  const ok = (result) => ({ type: "result", subtype: "success", is_error: false, result });
  const d = (text) => decideStatus({ agentExit: 0, resultEvent: ok(text), today: "2026-12-20" });
  assert.equal(d("RESULT: BLOCKED waits on #4018").status, "Blocked");
  assert.equal(d("RESULT: BLOCKED waits on #4018").gatedUntil, undefined);
  const g = d("RESULT: BLOCKED budget resets gated-until=2027-01-01");
  assert.equal(g.status, "Time gated");
  assert.equal(g.gatedUntil, "2027-01-01");
  assert.equal(g.why, "gated-until=2027-01-01");
  assert.equal(d("RESULT: BLOCKED go needed needs-human=go").status, "Needs human");
  assert.equal(d("RESULT: BLOCKED x gated-until=2027-01-01 needs-human=decision").status, "Needs human", "needs-human wins");
  assert.equal(d("all done, no result line").status, "Needs human");
  // A bad or past date is ignored: the normal column.
  for (const bad of ["2027-02-30", "2027-13-01", "2026-12-20", "2026-12-01", "tomorrow"]) {
    const r = d(`RESULT: BLOCKED x gated-until=${bad}`);
    assert.equal(r.status, "Blocked", bad);
    assert.equal(r.gatedUntil, undefined, bad);
  }
  assert.match(d("RESULT: BLOCKED x gated-until=2026-12-01").why, /ignored: not after 2026-12-20/);
  // gated-until only gates a BLOCKED run.
  assert.equal(d("RESULT: PASS done gated-until=2027-01-01").status, "Done");
  assert.equal(d("RESULT: PARKED #1 gated-until=2027-01-01").status, "In review");
  assert.equal(d("RESULT: PARTIAL left gated-until=2027-01-01").status, "Needs human");
  assert.equal(d("RESULT: FAIL why").status, "Needs human");
});

test("isCalendarDate and today", () => {
  assert.ok(isCalendarDate("2028-02-29"));
  assert.ok(!isCalendarDate("2027-02-29"));
  assert.ok(!isCalendarDate("2027-1-01"));
  const late = Date.parse("2026-12-21T03:30:00Z");
  assert.equal(today(late), "2026-12-21");
  assert.equal(today(late, "America/New_York"), "2026-12-20");
  assert.equal(today(late, "Not/AZone"), "2026-12-21");
});

test("decideStatus maps verdicts to board columns", () => {
  const ok = (result) => ({ type: "result", subtype: "success", is_error: false, result });
  assert.equal(decideStatus({ agentExit: 0, resultEvent: ok("RESULT: PASS done") }).status, "Done");
  assert.equal(decideStatus({ agentExit: 0, resultEvent: ok("RESULT: PARKED #1") }).status, "In review");
  assert.equal(decideStatus({ agentExit: 0, resultEvent: ok("RESULT: PARTIAL tests") }).status, "Needs human");
  assert.equal(decideStatus({ agentExit: 0, resultEvent: ok("bye") }).status, "Needs human");
  assert.equal(decideStatus({ agentExit: 0, resultEvent: ok("RESULT: PASS x needs-human=go") }).status, "Needs human");
  assert.equal(decideStatus({ agentExit: 1, resultEvent: null }).status, "Failed");
  assert.equal(decideStatus({ agentExit: 1, resultEvent: { type: "result", subtype: "error_max_turns", is_error: true } }).status, "Failed");
});

test("fmtDuration", () => {
  assert.equal(fmtDuration(5000), "5s");
  assert.equal(fmtDuration(83000), "1m23s");
  assert.equal(fmtDuration(3_720_000), "1h02m");
});

test("format-stream + finish end to end on a fixture", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aiq-"));
  const jsonl = path.join(dir, "t.jsonl");
  const result = path.join(dir, "r.json");
  const fmt = spawnSync("node", [path.join(root, "bin/format-stream.mjs"), "--jsonl", jsonl, "--result", result], {
    input: fs.readFileSync(path.join(here, "fixture-stream.jsonl")),
    encoding: "utf8",
  });
  assert.equal(fmt.status, 0, fmt.stderr);
  assert.match(fmt.stdout, /▶ Bash: git status/);
  assert.doesNotMatch(fmt.stdout, /ghp_/);
  assert.doesNotMatch(fs.readFileSync(jsonl, "utf8"), /ghp_/);
  assert.ok(fmt.stdout.split("\n").every((l) => !l.trimStart().startsWith("::")));

  const out = path.join(dir, "out");
  const sum = path.join(dir, "sum.md");
  const fin = spawnSync("node", [path.join(root, "bin/finish.mjs"), "--exit", "0", "--result", result], {
    env: { ...process.env, GITHUB_OUTPUT: out, GITHUB_STEP_SUMMARY: sum },
    encoding: "utf8",
  });
  assert.equal(fin.status, 0, fin.stderr);
  const outputs = fs.readFileSync(out, "utf8");
  assert.match(outputs, /^status=Done$/m);
  assert.match(outputs, /^verdict=PASS$/m);
  assert.match(fs.readFileSync(sum, "utf8"), /Agent run: Done/);
});

test("finish: no result file -> Failed; cancelled -> Failed", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aiq-"));
  const out = path.join(dir, "out");
  const fin = spawnSync("node", [path.join(root, "bin/finish.mjs"), "--exit", "143", "--result", path.join(dir, "missing.json"), "--outcome", "cancelled"], {
    env: { ...process.env, GITHUB_OUTPUT: out, GITHUB_STEP_SUMMARY: path.join(dir, "s.md") },
    encoding: "utf8",
  });
  assert.equal(fin.status, 0);
  assert.match(fs.readFileSync(out, "utf8"), /^status=Failed$/m);
});

test("plural", () => {
  assert.equal(plural(1, "turn"), "1 turn");
  assert.equal(plural(3, "turn"), "3 turns");
  assert.equal(plural(0, "turn"), "0 turns");
});

test("Grok: a token in a command's byte-array output is redacted from the log, transcript and result", () => {
  const token = "ghp_" + "a1B2".repeat(9);
  const out = `line one\n${token}\n`;
  const ev = (r) => JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "c", content: JSON.stringify(r) }] } });
  const lines = [
    ev({ type: "Bash", output: [...Buffer.from(out)], output_for_prompt: `exit: 0\n${out}` }),
    ev({ type: "Unknown", chunks: [{ raw: [...Buffer.from(out)] }], note: `x\n${token}` }),
    ev({ type: "ReadFile", FileContent: { content: `1→${token}` } }),
  ];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aiq-grokfmt-"));
  const jsonl = path.join(dir, "t.jsonl");
  const r = spawnSync("node", [path.join(root, "bin/format-stream.mjs"), "--format", "grok-json", "--jsonl", jsonl], { input: lines.join("\n") + "\n", encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const saved = fs.readFileSync(jsonl, "utf8");
  for (const text of [r.stdout, saved]) {
    assert.ok(!text.includes(token) && !text.includes([...Buffer.from(token)].join(",")), text);
    assert.equal(text.match(/REDACTED:github-token/g).length >= 3, true);
  }
  assert.match(r.stdout, /┆ exit: 0\n┆ line one\n/);
});

// Issue #53: Needs human only for a person step; waits are read from explicit tags only.
test("decideStatus: dependency and infra waits go to Blocked/Time gated; only person categories are Needs human", () => {
  const ok = (result) => ({ type: "result", subtype: "success", is_error: false, result });
  const people = ["go", "secret", "prod-write", "hand-merge", "decision"];
  const d = (text, humanCategories = people) => decideStatus({ agentExit: 0, resultEvent: ok(text), today: "2026-12-25", humanCategories });
  // A PR that waits on another issue's PR.
  assert.equal(d("RESULT: PARKED #12 waits on #34").status, "In review");
  assert.equal(d("RESULT: PARTIAL PR open, blocked-by=#34").status, "Blocked");
  assert.equal(d("RESULT: PARTIAL PR open, waits on #34").status, "Blocked");
  assert.equal(d("RESULT: BLOCKED starts after #34").status, "Blocked");
  // Infra and date waits, by explicit tag.
  const w = d("RESULT: PARTIAL CI run has not started wait=infra");
  assert.equal(w.status, "Blocked");
  assert.match(w.why, /wait=infra/);
  assert.equal(d("RESULT: PARTIAL out of runs wait=quota").status, "Blocked");
  const g = d("RESULT: PARTIAL waiting for the billing reset wait=quota gated-until=2027-01-01");
  assert.equal(g.status, "Time gated");
  assert.equal(g.gatedUntil, "2027-01-01");
  assert.equal(d("RESULT: PARTIAL waiting for the reset wait=quota gated-until=2026-12-01").status, "Blocked");
  assert.equal(d("RESULT: PARTIAL waiting for the reset gated-until=2027-01-01").status, "Needs human");
  // Unexplained PARTIAL stays with a person.
  assert.equal(d("RESULT: PARTIAL tests").status, "Needs human");
  // Everyday words in the reason are not wait tags (review on #56).
  for (const line of [
    "RESULT: PARTIAL pick window lock test still fails",
    "RESULT: PARTIAL score reset on week rollover not handled yet",
    "RESULT: PARTIAL slate page renders but standings wrong",
    "RESULT: PARTIAL quota page shows the wrong period",
    "RESULT: PARTIAL the await=infra helper is half done",
    "RESULT: PARTIAL see issue #34 for the design",
  ]) {
    assert.equal(d(line).status, "Needs human", line);
  }
  // A tag outside the person categories is not a person step.
  const notPerson = d("RESULT: BLOCKED CI run never started needs-human=infra");
  assert.equal(notPerson.status, "Blocked");
  assert.match(notPerson.why, /needs-human=infra is not a person category/);
  const goOff = d("RESULT: BLOCKED CI run never started needs-human=go", ["secret", "hand-merge"]);
  assert.equal(goOff.status, "Blocked");
  assert.match(goOff.why, /needs-human=go is not a person category/);
  assert.equal(d("RESULT: BLOCKED ready to ship needs-human=go").status, "Needs human");
  assert.equal(d("RESULT: BLOCKED merge it needs-human=hand-merge").status, "Needs human");
  // No list: any category is a person step (today's behaviour).
  assert.equal(d("RESULT: BLOCKED CI never started needs-human=go", null).status, "Needs human");
});

test("parseHumanCategories / isHumanCategory", () => {
  assert.deepEqual(parseHumanCategories("Secret, hand-merge\ndecision"), ["secret", "hand-merge", "decision"]);
  assert.equal(parseHumanCategories(""), null);
  assert.ok(isHumanCategory("go", null));
  assert.ok(!isHumanCategory("go", ["secret"]));
});

test("redact: a colour code right before a token doesn't hide it", () => {
  const t = "ghp_" + "a1B2".repeat(9);
  assert.equal(redact(`\x1b[32m${t}\x1b[0m`), "[REDACTED:github-token]");
  assert.equal(redact(`\x1b]8;;x\x07${t}`), "[REDACTED:github-token]");
  assert.equal(redact("\x1b[1mbold\x1b[0m"), "bold");
});
