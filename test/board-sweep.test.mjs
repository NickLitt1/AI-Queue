import { test } from "node:test";
import assert from "node:assert/strict";
import { boardsToSweep, sweepValue } from "../lib/board-sweep.mjs";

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
