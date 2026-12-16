import { test } from "node:test";
import assert from "node:assert/strict";
import { boardsToSweep, sweepDecision, sweepValue } from "../lib/board-sweep.mjs";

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
