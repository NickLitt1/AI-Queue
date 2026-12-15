import { test } from "node:test";
import assert from "node:assert/strict";
import { NOT_LOGGED_IN, knownFailure } from "../lib/failure.mjs";

const ev = (result, extra = {}) => ({ type: "result", is_error: true, result, ...extra });

test("knownFailure: no login", () => {
  assert.equal(knownFailure({ agentExit: 3, resultEvent: null, hasResultLine: false }), NOT_LOGGED_IN);
  assert.equal(knownFailure({ agentExit: 1, resultEvent: ev("Invalid API key · Please run /login"), hasResultLine: false }), NOT_LOGGED_IN);
});

test("knownFailure: usage limit, with the reset time when the message has one", () => {
  assert.equal(
    knownFailure({ agentExit: 1, resultEvent: ev("Claude AI usage limit reached|1765900800"), hasResultLine: false }),
    "Claude usage limit reached (resets 2025-12-16T16:00Z); the job did not finish",
  );
  assert.match(knownFailure({ agentExit: 1, resultEvent: ev("5-hour limit reached ∙ resets 3pm"), hasResultLine: false }), /limit reached \(resets 3pm\)/);
  assert.match(knownFailure({ agentExit: 1, resultEvent: ev("You've hit your limit · resets 9pm (America/New_York)"), hasResultLine: false }), /usage limit reached/);
  assert.match(knownFailure({ agentExit: 1, resultEvent: ev("API Error", { api_error_status: 429 }), hasResultLine: false }), /usage limit reached; the job/);
});

test("knownFailure: none when the agent answered, or for other failures", () => {
  assert.equal(knownFailure({ agentExit: 0, resultEvent: ev("hit your limit… RESULT: DONE"), hasResultLine: true }), null);
  assert.equal(knownFailure({ agentExit: 1, resultEvent: ev("something else broke"), hasResultLine: false }), null);
  assert.equal(knownFailure({ agentExit: 1, resultEvent: null, hasResultLine: false }), null);
});
