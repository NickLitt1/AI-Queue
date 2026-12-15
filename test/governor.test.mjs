import { test } from "node:test";
import assert from "node:assert/strict";
import { clock, fleetCounts, headerText, pausedUnits, plan } from "../lib/governor.mjs";

const u = (name, active, busy = false) => ({ name, active, busy });

test("plan: never stops a busy runner; stops idle ones last-first; starts up to the cap", () => {
  assert.deepEqual(plan([u("a", true, true), u("b", true)], 0), { start: [], stop: ["b"], want: 0 });
  assert.deepEqual(plan([u("a", true), u("b", true)], 1), { start: [], stop: ["b"], want: 1 });
  assert.deepEqual(plan([u("a", false), u("b", false)], 1), { start: ["a"], stop: [], want: 1 });
  assert.deepEqual(plan([u("a", false), u("b", true)], 5), { start: ["a"], stop: [], want: 2 });
  assert.deepEqual(plan([u("a", true, true), u("b", true, true)], 0), { start: [], stop: [], want: 0 });
  assert.equal(plan([u("a", true)], NaN).want, 0);
});

test("header: gap, tier, a clock-time slot estimate in the chosen zone, runners, as-of", () => {
  const now = new Date("2026-12-15T20:31:00Z");
  const h = headerText(
    { ais: { claude: { cap: 0, tier: "pause", gap: 0.075, slotAt: "2026-12-15T21:05:00Z" }, grok: { cap: 2, tier: "normal", gap: -1.3 } } },
    { claude: { listening: 0, installed: 2, busy: 0 } },
    { tz: "America/New_York", now },
  );
  assert.equal(h, "Claude +0.1 · paused · slot ~4:05 PM EST · runners 0/2 │ Grok −1.3 · normal │ as of 3:31 PM EST");
  assert.match(headerText({ ais: { claude: { cap: 0, tier: "pause", gap: 9, slotNote: "at reset" } } }, {}, { tz: "UTC", now }), /slot at reset/);
  assert.match(headerText({ ais: {} }, {}, { tz: "UTC", now }), /^pace unknown │ as of 8:31 PM UTC$/);
});

test("clock: another day gets its weekday", () => {
  const now = new Date("2026-12-15T20:31:00Z");
  assert.equal(clock("2026-12-17T14:00:00Z", "America/New_York", now), "Thu 9:00 AM EST");
});

test("header: an estimate already past reads 'slot due', not an old time", () => {
  const now = new Date("2026-12-15T20:41:00Z");
  assert.match(headerText({ ais: { claude: { cap: 0, tier: "pause", gap: 0.1, slotAt: "2026-12-15T20:36:00Z" } } }, {}, { tz: "America/New_York", now }), /paused · slot due │/);
});

test("pausedUnits: only runners stopped on purpose get the label; one that failed to start doesn't", () => {
  const s = (name, active) => ({ name, active });
  assert.deepEqual(pausedUnits([s("a", false), s("b", false)], 0), ["a", "b"]);
  // want 1 but both stopped: one is paused, the other should be up and isn't -> no label (pages).
  assert.deepEqual(pausedUnits([s("a", false), s("b", false)], 1), ["b"]);
  assert.deepEqual(pausedUnits([s("a", true), s("b", false)], 2), []);
  assert.deepEqual(pausedUnits([s("a", true), s("b", true)], 0), []);
});

test("fleetCounts: all hosts' runners with the label; offline ones count as installed only", () => {
  const r = (status, busy, ...labels) => ({ status, busy, labels: labels.map((name) => ({ name })) });
  assert.deepEqual(
    fleetCounts([r("online", true, "claude-agent"), r("online", false, "claude-agent"), r("offline", false, "claude-agent"), r("online", true, "aiq-control")], "claude-agent"),
    { installed: 3, listening: 2, busy: 1 },
  );
  assert.deepEqual(fleetCounts(undefined, "x"), { installed: 0, listening: 0, busy: 0 });
});
