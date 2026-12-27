import assert from "node:assert/strict";
import test from "node:test";
import { parseDuration } from "../lib/parse-duration.mjs";

test("parseDuration reads each unit", () => {
  assert.equal(parseDuration("90s"), 90);
  assert.equal(parseDuration("15m"), 900);
  assert.equal(parseDuration("2h"), 7200);
  assert.equal(parseDuration("1d"), 86_400);
  assert.equal(parseDuration("soon"), null);
  assert.equal(parseDuration("1h30m"), 5400);
  assert.equal(parseDuration("5mfoo"), null);
  assert.equal(parseDuration(""), null);
});
