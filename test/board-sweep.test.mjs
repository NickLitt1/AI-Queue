import { test } from "node:test";
import assert from "node:assert/strict";
import { boardsToSweep, dayIn, gateOf, gateStillShut, sweepDecision, sweepValue } from "../lib/board-sweep.mjs";

const item = (agent, state) => ({ fieldValueByName: agent ? { name: agent } : null, content: state ? { state } : {} });

test("sweepValue: finished work moves to Done; open, unowned or already-Done items stay", () => {
  assert.equal(sweepValue(item("In review", "CLOSED")), "Done");
  assert.equal(sweepValue(item("Running", "MERGED")), "Done");
  assert.equal(sweepValue(item("Needs human", "CLOSED")), "Done");
  assert.equal(sweepValue(item("In review", "OPEN")), null);
  assert.equal(sweepValue(item("Done", "CLOSED")), null);
  assert.equal(sweepValue(item(null, "CLOSED")), null, "no Agent value: not ours");
  assert.equal(sweepValue(item("Ready", undefined)), null, "draft item: no content state");
});

test("boardsToSweep: default plus per-repo boards, once each; bad JSON is ignored", () => {
  assert.deepEqual(boardsToSweep("2", '{"o/a": 3, "o/b": 2}'), ["2", "3"]);
  assert.deepEqual(boardsToSweep("", '{"o/a": 3}'), ["3"]);
  assert.deepEqual(boardsToSweep("2", "not json"), ["2"]);
  assert.deepEqual(boardsToSweep(undefined, undefined), []);
});

const NOW = Date.parse("2026-12-16T16:00:00Z");
const issue = (agent, updatedAt, extra = {}) => ({
  fieldValueByName: { name: agent, updatedAt },
  content: { state: "OPEN", number: 3980, repository: { nameWithOwner: "o/r" }, ...extra },
});
const xref = (pr) => ({ timelineItems: { nodes: [{ source: { repository: { nameWithOwner: "o/r" }, merged: true, ...pr } }] } });

test("sweepDecision: the issue's own merged PR clears In review / Needs human / Failed", () => {
  const own = xref({ number: 4055, title: "feat(sentry): official withSentry (#3980)", mergedAt: "2026-12-16T15:21:39Z" });
  for (const agent of ["In review", "Needs human", "Failed"]) {
    assert.deepEqual(sweepDecision(issue(agent, "2026-12-15T19:48:58Z", own), { now: NOW }), { value: "Done", why: "PR #4055 merged" });
  }
  const body = xref({ number: 7, title: "x", body: "Fixes #3980", mergedAt: "2026-12-16T15:00:00Z" });
  assert.equal(sweepValue(issue("Needs human", "2026-12-16T14:00:00Z", body), { now: NOW }), "Done");
  const closing = { closedByPullRequestsReferences: { nodes: [{ number: 8, merged: true, mergedAt: "2026-12-16T15:00:00Z" }] } };
  assert.equal(sweepValue(issue("In review", "2026-12-16T14:00:00Z", closing), { now: NOW }), "Done");
});

test("sweepDecision: merged PRs that aren't the issue's own, or merged before the mark, don't count", () => {
  const at = "2026-12-16T14:00:00Z";
  const mention = xref({ number: 4058, title: "chore: retire the pilot (#4057)", body: "see #3980", mergedAt: "2026-12-16T15:00:00Z" });
  assert.equal(sweepValue(issue("Needs human", at, mention), { now: NOW }), null);
  const before = xref({ number: 9, title: "x (#3980)", mergedAt: "2026-12-16T13:00:00Z" });
  assert.equal(sweepValue(issue("Needs human", at, before), { now: NOW }), null, "a job flagged it after that merge");
  const other = { timelineItems: { nodes: [{ source: { repository: { nameWithOwner: "o/other" }, merged: true, number: 1, title: "x (#3980)", mergedAt: "2026-12-16T15:00:00Z" } }] } };
  assert.equal(sweepValue(issue("Needs human", at, other), { now: NOW }), null, "another repo's #3980");
  const open = xref({ number: 10, title: "x (#3980)", merged: false, mergedAt: null });
  assert.equal(sweepValue(issue("In review", at, open), { now: NOW }), null);
});

test("sweepDecision: Needs human and Failed expire after staleDays; In review doesn't", () => {
  const old = "2026-12-12T15:00:00Z";
  assert.deepEqual(sweepDecision(issue("Needs human", old), { now: NOW }), { value: "Done", why: "Needs human for over 3d with no change" });
  assert.equal(sweepValue(issue("Failed", old), { now: NOW }), "Done");
  assert.equal(sweepValue(issue("In review", old), { now: NOW }), null, "an open PR in review isn't stale");
  assert.equal(sweepValue(issue("Running", old), { now: NOW }), null);
  assert.equal(sweepValue(issue("Needs human", "2026-12-15T19:50:06Z"), { now: NOW }), null, "under 3 days");
  assert.equal(sweepValue(issue("Needs human", old), { now: NOW, staleDays: 0 }), null, "0 turns it off");
  assert.equal(sweepValue(issue("Needs human", old), { now: NOW, staleDays: 7 }), null);
});

// Time gated. 2026-12-17T03:30Z is Dec 16 in New York, Dec 17 in UTC.
const gatedItem = (agent, date, state = "OPEN", updatedAt = "2026-12-01T00:00:00Z") => ({
  fieldValueByName: { name: agent, updatedAt },
  gate: date === undefined ? null : { date },
  content: { state, number: 4035, repository: { nameWithOwner: "o/r" } },
});
const LATE = Date.parse("2026-12-17T03:30:00Z");

test("dayIn / gateOf: the day in a zone, a bad zone is UTC; only YYYY-MM-DD gates", () => {
  assert.equal(dayIn(LATE, "America/New_York"), "2026-12-16");
  assert.equal(dayIn(LATE, "UTC"), "2026-12-17");
  assert.equal(dayIn(LATE, "Not/AZone"), "2026-12-17");
  assert.equal(dayIn(LATE, ""), "2026-12-17");
  assert.equal(gateOf(gatedItem("Ready", "2027-04-06")), "2027-04-06");
  assert.equal(gateOf(gatedItem("Ready", "soon")), null);
  assert.equal(gateOf(gatedItem("Ready", undefined)), null);
});

test("gateStillShut: a real date after today, and nothing else", () => {
  assert.equal(gateStillShut("2027-04-06", "2026-12-16"), true);
  assert.equal(gateStillShut("2026-12-16", "2026-12-16"), false, "the gate opens on its day");
  assert.equal(gateStillShut("2026-12-01", "2026-12-16"), false);
  assert.equal(gateStillShut("soon", "2026-12-16"), false);
  assert.equal(gateStillShut(null, "2026-12-16"), false);
  assert.equal(gateStillShut("2027-04-06", ""), false);
});

test("a future Gated until moves an open item to Time gated, including Done, but not a running one", () => {
  for (const col of ["Ready", "In review", "Needs human", "Blocked", "Failed", "Done"]) {
    assert.deepEqual(sweepDecision(gatedItem(col, "2027-04-06"), { now: NOW }), {
      value: "Time gated",
      why: "gated until 2027-04-06",
    });
  }
  assert.equal(sweepDecision(gatedItem("Running", "2027-04-06"), { now: NOW }), null, "a job is mid-run");
  assert.equal(sweepDecision(gatedItem("Done", "2026-12-01"), { now: NOW }), null, "gate already open");
  assert.equal(sweepDecision(gatedItem("Done", "2027-04-06", "CLOSED"), { now: NOW }), null, "closed and Done stays Done");
  assert.equal(sweepDecision(gatedItem("Needs human", "2027-04-06", "CLOSED"), { now: NOW }).value, "Done");
  assert.equal(sweepDecision({ ...gatedItem("Ready", "2027-04-06"), fieldValueByName: null }, { now: NOW }), null, "not ours");
});

test("a gated Needs human item is not expired by stale_days (it moves to Time gated instead)", () => {
  // Needs human since Dec 1, stale after 3 days, but gated: Time gated, never Done.
  assert.equal(sweepDecision(gatedItem("Needs human", "2027-04-06"), { now: NOW, staleDays: 3 }).value, "Time gated");
  assert.equal(sweepDecision(gatedItem("Time gated", "2027-04-06"), { now: NOW, staleDays: 3 }), null);
});

test("on its day a Time gated item goes back to Needs human; the day is the board's zone", () => {
  // Gate Dec 17: open in UTC at 03:30Z, still shut in New York (Dec 16 there).
  assert.deepEqual(sweepDecision(gatedItem("Time gated", "2026-12-17"), { now: LATE, tz: "UTC" }), {
    value: "Needs human",
    why: "gate passed (Gated until 2026-12-17)",
  });
  assert.equal(sweepDecision(gatedItem("Time gated", "2026-12-17"), { now: LATE, tz: "America/New_York" }), null);
  // A past gate on another column changes nothing: the usual rules apply.
  assert.equal(sweepDecision(gatedItem("In review", "2026-12-01"), { now: NOW }), null);
});

test("a Time gated item with no date stays where a person put it", () => {
  assert.equal(sweepDecision(gatedItem("Time gated", undefined), { now: NOW, staleDays: 1 }), null);
  assert.equal(sweepDecision(gatedItem("Time gated", "bad"), { now: NOW }), null);
});

// Issue #43: Blocked is a job's end column like Needs human and Failed.
test("Blocked expires like Needs human and Failed, and clears when the issue's own PR merges", () => {
  const old = "2026-12-12T00:00:00Z";
  assert.deepEqual(sweepDecision(issue("Blocked", old), { now: NOW }), { value: "Done", why: "Blocked for over 3d with no change" });
  assert.equal(sweepValue(issue("Blocked", "2026-12-15T19:50:06Z"), { now: NOW }), null, "under 3 days");
  assert.equal(sweepValue(issue("Blocked", old), { now: NOW, staleDays: 0 }), null);
  const merged = xref({ number: 4018, title: "fix (#3980)", mergedAt: "2026-12-16T14:00:00Z" });
  assert.deepEqual(sweepDecision(issue("Blocked", "2026-12-16T10:00:00Z", merged), { now: NOW }), { value: "Done", why: "PR #4018 merged" });
  assert.equal(sweepValue(item("Blocked", "CLOSED")), "Done");
});
