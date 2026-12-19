import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { GH_MAX_BUFFER, ghFailure, runGh } from "../lib/gh-run.mjs";

// A stand-in for gh that prints `n` bytes: the board query reached 1,055,853 bytes on 2026-12-19.
const big = (n) => [process.execPath, "-e", `process.stdout.write("x".repeat(${n}))`];

test("runGh reads more than spawnSync's 1 MiB default", () => {
  const n = 1_055_853;
  const old = spawnSync(big(n)[0], big(n).slice(1), { encoding: "utf8" });
  assert.equal(old.status, null, "the default buffer kills the child (the 2026-12-19 failure)");
  const r = runGh(big(n), []);
  assert.equal(r.status, 0);
  assert.equal(r.stdout.length, n);
});

test("ghFailure names an overflow instead of echoing stdout", () => {
  const r = runGh(big(GH_MAX_BUFFER + 1), []);
  const msg = ghFailure(r, "gh api graphql");
  assert.match(msg, /ENOBUFS/);
  assert.ok(msg.length < 200, msg);
});

test("ghFailure keeps stderr for an ordinary non-zero exit", () => {
  const r = runGh([process.execPath, "-e", "console.error('HTTP 401'); process.exit(1)"], []);
  assert.equal(ghFailure(r, "gh api"), "gh api: exit 1: HTTP 401");
});
