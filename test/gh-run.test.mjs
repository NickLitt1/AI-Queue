import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { GH_MAX_BUFFER, ghEnv, ghFailure, runGh } from "../lib/gh-run.mjs";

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

// A workflow passes an unset optional secret (board_token, the App token) as GH_TOKEN="". gh must
// then use the host login, exactly as when the step sets no GH_TOKEN.
const showToken = [process.execPath, "-e", "process.stdout.write('GH_TOKEN' in process.env ? 'set:' + process.env.GH_TOKEN : 'unset')"];

test("runGh drops an empty GH_TOKEN (unset secret: host login, as before)", () => {
  assert.equal(runGh(showToken, [], { env: { ...process.env, GH_TOKEN: "" } }).stdout, "unset");
  const { GH_TOKEN: _drop, ...noToken } = process.env;
  assert.equal(runGh(showToken, [], { env: noToken }).stdout, "unset");
});

test("runGh passes a set GH_TOKEN through (board_token / App token)", () => {
  assert.equal(runGh(showToken, [], { env: { ...process.env, GH_TOKEN: "t0k" } }).stdout, "set:t0k");
});

test("ghEnv leaves an env without an empty GH_TOKEN untouched", () => {
  const env = { A: "1", GH_TOKEN: "x" };
  assert.equal(ghEnv(env), env);
  assert.deepEqual(ghEnv({ A: "1", GH_TOKEN: "" }), { A: "1" });
});
