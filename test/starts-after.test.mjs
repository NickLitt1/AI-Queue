// The "Starts after" lines: what counts as one, and when an issue may start.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  evaluateGate,
  gateRefs,
  markerLines,
  parseCondition,
  parseStartsAfter,
} from "../lib/starts-after.mjs";

const NOW = new Date("2026-12-11T12:00:00Z");
const body = (text) => [{ source: "body", text, mayRelease: true }];
/** The conditions of a text whose markers all parse. */
const waitsFor = (text) => text.split("\n").flatMap((line) => {
  const g = parseStartsAfter(body(line));
  assert.deepEqual(g.problems, []);
  return g.conditions.map((c) => c.text);
});
const OPEN_PR = { state: "open", isPr: true, merged: false };
const MERGED_PR = { state: "closed", isPr: true, merged: true };
const CLOSED_PR = { state: "closed", isPr: true, merged: false };
const OPEN_ISSUE = { state: "open", isPr: false, merged: false };
const CLOSED_ISSUE = { state: "closed", isPr: false, merged: false };
const ev = (text, refs = {}, now = NOW, self = 1) =>
  evaluateGate(parseStartsAfter(body(text), { self }), {
    lookup: (n) => refs[n],
    now,
  });

test("parse: merged, closed and a time, each its own kind", () => {
  assert.deepEqual(parseCondition("#10 merged"), {
    kind: "merged",
    ref: 10,
    text: "#10 merged",
  });
  assert.deepEqual(parseCondition("issue #11 closed"), {
    kind: "closed",
    ref: 11,
    text: "#11 closed",
  });
  assert.deepEqual(parseCondition("PR #12 is merged."), {
    kind: "merged",
    ref: 12,
    text: "#12 merged",
  });
  const t = parseCondition("2026-12-11T09:00-05:00");
  assert.equal(t.kind, "time");
  assert.equal(t.at, "2026-12-11T14:00:00.000Z");
  assert.equal(
    parseCondition("2026-12-11T14:00:30Z").at,
    "2026-12-11T14:00:30.000Z",
  );
});

test("parse: a time without an offset, a bad date and free text are errors (fail closed)", () => {
  assert.match(parseCondition("2026-12-11T09:00").error, /needs an offset/);
  assert.match(parseCondition("2026-12-11").error, /needs an offset/);
  assert.match(parseCondition("2026-13-45T09:00Z").error, /not a valid time/);
  assert.match(parseCondition("when the release lands").error, /unparseable/);
  assert.match(parseCondition("2026-02-30T00:00Z").error, /not a valid time/);
  assert.match(parseCondition("#10 deployed").error, /unparseable/);
});

test("marker lines: bullets, quotes and bold count; backticked mentions, fences and HTML comments do not", () => {
  const text = [
    "Starts after: #1 merged",
    "- Starts after: #2 closed",
    "> **Starts after:** #3 merged",
    "  * starts after: 2026-12-11T09:00Z",
    "Use `Starts after: #4 merged` on the item.",
    "  - `Starts after: #5 merged` (PR merged)",
    "```",
    "Starts after: #6 merged",
    "```",
    "<!-- Starts after: #7 merged -->",
    "Nothing starts after: this",
  ].join("\n");
  assert.deepEqual(markerLines(text), [
    "#1 merged",
    "#2 closed",
    "#3 merged",
    "2026-12-11T09:00Z",
  ]);
});

test("several conditions on a line, and several lines and sources, are ANDed", () => {
  const g = parseStartsAfter([
    {
      source: "body",
      text: "Starts after: #10 merged, #11 closed and 2026-12-11T09:00-05:00",
    },
    {
      source: "comment 5",
      text: "Starts after: #12 closed\nStarts after: #10 merged",
    },
  ]);
  assert.equal(g.present, true);
  assert.deepEqual(
    g.conditions.map((c) => c.text),
    ["#10 merged", "#11 closed", "2026-12-11T09:00-05:00", "#12 closed"],
  );
  assert.deepEqual(g.sources, ["body", "comment 5"]);
  assert.deepEqual(gateRefs(g), [10, 11, 12]);
  assert.deepEqual(g.problems, []);
});

test("AND: met only when every condition is met", () => {
  const text = "Starts after: #10 merged, #11 closed";
  assert.equal(ev(text, { 10: MERGED_PR, 11: OPEN_ISSUE }).status, "waiting");
  assert.equal(ev(text, { 10: OPEN_PR, 11: CLOSED_ISSUE }).status, "waiting");
  const met = ev(text, { 10: MERGED_PR, 11: CLOSED_ISSUE });
  assert.equal(met.status, "met");
});

test("merged vs closed", () => {
  // merged: only a merged PR.
  assert.equal(ev("Starts after: #10 merged", { 10: MERGED_PR }).status, "met");
  assert.equal(
    ev("Starts after: #10 merged", { 10: OPEN_PR }).status,
    "waiting",
  );
  const unmerged = ev("Starts after: #10 merged", { 10: CLOSED_PR });
  assert.equal(unmerged.status, "problem");
  assert.match(unmerged.text, /closed without merging/);
  const onIssue = ev("Starts after: #10 merged", { 10: CLOSED_ISSUE });
  assert.equal(onIssue.status, "problem");
  assert.match(onIssue.text, /is an issue, not a PR/);
  // closed: an issue or a PR, merged or not.
  assert.equal(
    ev("Starts after: #10 closed", { 10: CLOSED_ISSUE }).status,
    "met",
  );
  assert.equal(ev("Starts after: #10 closed", { 10: CLOSED_PR }).status, "met");
  assert.equal(ev("Starts after: #10 closed", { 10: MERGED_PR }).status, "met");
  assert.equal(
    ev("Starts after: #10 closed", { 10: OPEN_ISSUE }).status,
    "waiting",
  );
});

test("time: waiting before, met at and after (offset honoured)", () => {
  const text = "Starts after: 2026-12-11T09:00-05:00"; // 14:00Z
  assert.equal(
    ev(text, {}, new Date("2026-12-11T13:59:59Z")).status,
    "waiting",
  );
  assert.equal(ev(text, {}, new Date("2026-12-11T14:00:00Z")).status, "met");
  assert.equal(ev(text, {}, new Date("2026-12-12T00:00:00Z")).status, "met");
  assert.match(
    ev(text, {}, new Date("2026-12-11T13:00:00Z")).text,
    /not before 2026-12-11T14:00:00.000Z/,
  );
});

test("releases: hold is parsed; any other label is a problem (an unrelated hold is never lifted)", () => {
  const g = parseStartsAfter(body("Starts after: #10 merged; releases: hold"));
  assert.deepEqual(g.releases, ["hold"]);
  assert.deepEqual(g.problems, []);
  assert.deepEqual(
    parseStartsAfter(body("Starts after: #10 merged")).releases,
    [],
  );
  const bad = ev("Starts after: #10 merged; releases: blocked", {
    10: MERGED_PR,
  });
  assert.equal(bad.status, "problem");
  assert.match(bad.text, /not releasable/);
  const junk = ev("Starts after: #10 merged; whenever", { 10: MERGED_PR });
  assert.equal(junk.status, "problem");
});

test("fail closed: unparseable marker, missing ref, self-reference, empty marker", () => {
  const unparse = ev("Starts after: the release lands", {});
  assert.equal(unparse.status, "problem");
  // One bad token poisons the whole gate even when the rest is met.
  assert.equal(
    ev("Starts after: #10 merged, soon", { 10: MERGED_PR }).status,
    "problem",
  );
  const missing = ev("Starts after: #999 closed", { 999: { missing: true } });
  assert.equal(missing.status, "problem");
  assert.match(missing.text, /#999 not found/);
  const self = ev("Starts after: #1 closed", {}, NOW, 1);
  assert.equal(self.status, "problem");
  assert.match(self.text, /this item itself/);
  assert.equal(ev("Starts after:", {}).status, "problem");
});

test("a ref not read this cycle (or a failed read) stays unmet, never guessed", () => {
  const notRead = ev("Starts after: #10 merged", {});
  assert.equal(notRead.status, "waiting");
  assert.match(notRead.text, /#10 not read/);
  const failed = ev("Starts after: #10 merged", { 10: { error: "HTTP 502" } });
  assert.equal(failed.status, "waiting");
  assert.match(failed.text, /HTTP 502/);
});

test("ordering shorthand: `After #N` / `Blocked by #N` lines are `#N done` gates", () => {
  const text = [
    "After #3884",
    "- Blocked by #3883 and #3886.",
    "**After:** PR #12, #13",
    "> blocked by: issue #14 & #15",
    "After #16 merged and #17 is closed",
  ].join("\n");
  assert.deepEqual(waitsFor(text), [
    "#3884 done", "#3883 done", "#3886 done", "#12 done", "#13 done", "#14 done", "#15 done", "#16 merged", "#17 closed",
  ]);
  const g = parseStartsAfter(body("After #2"), { self: 1 });
  assert.equal(g.present, true);
  assert.deepEqual(g.problems, []);
  assert.deepEqual(g.conditions, [{ kind: "done", ref: 2, text: "#2 done" }]);
  assert.deepEqual(gateRefs(g), [2]);
  assert.deepEqual(parseCondition("#7 done"), {
    kind: "done",
    ref: 7,
    text: "#7 done",
  });
});

test("ordering shorthand: colon after the closing bold, and was/gets merged", () => {
  assert.deepEqual(
    waitsFor(
      [
        "**Blocked by**: #12",
        "**After**: #13",
        "__Blocked by__: #14",
        "**Blocked by:** #15",
        "After #5 was merged and #6 gets closed",
      ].join("\n"),
    ),
    ["#12 done", "#13 done", "#14 done", "#15 done", "#5 merged", "#6 closed"],
  );
});

test("a sentence, a mention in code and a comment are not markers", () => {
  const text = [
    "After the release we saw conflicts (#370).",
    "Blocked by the release (#3400)",
    "See `After #N` / `Blocked by #N` in the docs, and `After #5`.",
    "- `Starts after: #5 merged`",
    "Afterwards #5",
    "```",
    "After #6",
    "```",
    "<!-- Blocked by #7 -->",
    "<!--",
    "After #8",
    "-->",
  ].join("\n");
  assert.deepEqual(markerLines(text), []);
  assert.equal(ev(text).status, "none");
});

test("a line that starts like a marker but can't be read keeps the issue waiting", () => {
  const met = { 5: MERGED_PR };
  for (const line of [
    "Starts after the release", "After #5 merges", "after #5 merged, rerun it", "After #5, 2027-03-01", "Blocked by o/r#5",
    "Blocked by https://github.com/o/r/issues/5", "Blocked by #5 (the API)",
    "Blocked by <https://github.com/o/r/issues/5>", "Blocked by (#5)", "Blocked by GH-5", "After `#5` ships",
  ]) assert.equal(ev(line, met).status, "problem", line);
  for (const line of ["Starts after #5", "## Starts after: #5", "- [ ] Starts after: #5 merged", "1) After #5", "After `#5`",
    "Blocked by: **#5**", "Blocked by [#5](https://github.com/o/r/issues/5)", "Blocked by issues #5 and #5", "Blocked by: PRs #5", "*After* __#5__",
    "Blocked by: _#5_", "Blocked by PR#5"])
    assert.equal(ev(line, met).status, "met", line);
});

test("code blocks and comments end where GitHub ends them, so they hide no marker", () => {
  const found = (...lines) => assert.deepEqual(markerLines([...lines, "After #5"].join("\n")), ["#5"], lines.join("\n"));
  found("```x``` is broken");
  found("````", "```", "After #6", "````");
  found("~~~", "```", "After #6", "~~~");
  found("```js", "```js", "```");
  found("Write `<!--` to start a comment.");
  found("Text <!-- After #6", "After #7 --> more");
  // A fence ends with the quote or list item it is in.
  found("> ```", "> log", "");
  found("- ```", "  x", "");
  found("1. a", "2. ```", "   x", "");
  // Four spaces in is no fence, and "<!--" in a sentence opens no comment past its paragraph.
  found("    ```", "");
  found("Never write <!-- in titles.", "");
  found("- ```", "  After #6", "  ```");
  found("> ```", "> After #6", "> ```");
  // Also when the fence is on a later line of the list item, or in a quote inside a list or another quote.
  found("- item", "", "  ```", "  log", "");
  found("- a", "  - b", "", "    ```", "    log", "");
  found("> - ```", ">   x", ">");
  found("> > ```", "> > x", "> ");
  found("- ```", "> quoted");
  // In a list, a fence may be four spaces in and still hides its example.
  found("- a", "  - b", "", "    ```", "    After #6", "    ```", "");
  // A comment ends with its list item; in a sentence it stops at the next block; "\\<!--" is text.
  found("- item", "", "  <!-- x", "");
  found("Never write <!--", "- a -->");
  found("## About <!--");
  found("Type \\<!-- like this");
  assert.deepEqual(markerLines("- item\n\n  <!-- x\n  After #5\n  -->"), []);
  // A comment that starts a line goes on past blank lines; a fence or comment never closed hides the rest.
  found("<!-- a", "", "After #6", "-->");
  found("<!--> x", "");
  assert.deepEqual(markerLines("<!-- a\n\nAfter #5"), []);
  assert.deepEqual(markerLines("```\nAfter #5"), []);
});

test("`releases` counts only from a source that may release", () => {
  const text = "Starts after: #5 merged; releases: hold";
  const g = (mayRelease) => parseStartsAfter([{ source: "body", text, mayRelease }]);
  assert.deepEqual([g(true).releases, g(false).releases], [["hold"], []]);
  assert.equal(g(false).conditions.length, 1);
});

test("`#N done`: an issue waits until it closes; a PR until it merges", () => {
  assert.equal(ev("After #2", { 2: OPEN_ISSUE }).status, "waiting");
  assert.equal(ev("After #2", { 2: CLOSED_ISSUE }).status, "met");
  assert.equal(ev("After #2", { 2: OPEN_PR }).status, "waiting");
  assert.equal(ev("After #2", { 2: MERGED_PR }).status, "met");
  const closedPr = ev("After #2", { 2: CLOSED_PR });
  assert.equal(closedPr.status, "problem");
  assert.match(closedPr.problems[0], /closed without merging/);
  assert.equal(
    ev("Blocked by #2 and #3", { 2: CLOSED_ISSUE, 3: OPEN_ISSUE }).status,
    "waiting",
  );
  assert.equal(
    ev("Blocked by #2 and #3", { 2: CLOSED_ISSUE, 3: MERGED_PR }).status,
    "met",
  );
  assert.equal(ev("After #2", {}).status, "waiting"); // not read: never guessed
  assert.equal(ev("After #9", { 9: { missing: true } }).status, "problem");
  assert.match(ev("After #1").problems[0], /this item itself/);
  // The shorthand and a Starts-after marker on the same item are ANDed.
  assert.equal(
    ev("After #2\nStarts after: 2026-12-12T00:00Z", { 2: CLOSED_ISSUE }).status,
    "waiting",
  );
});
