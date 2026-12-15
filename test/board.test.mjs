import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const script = path.join(path.dirname(here), "bin/board.mjs");

test("failed gh call emits a warning annotation and exits 1", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aiq-board-"));
  const stub = path.join(dir, "stub.mjs");
  fs.writeFileSync(stub, "console.error('boom'); process.exit(1);\n");
  const r = spawnSync("node", [script, "--owner", "o", "--project", "1", "--url", "https://x/y/issues/1", "--value", "Done"], {
    encoding: "utf8",
    env: { ...process.env, AIQ_GH: `node ${stub}` },
  });
  assert.equal(r.status, 1);
  assert.match(r.stdout, /^::warning title=Board update failed::.*boom/m);
});

test("failed update appends the reason to the step summary", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aiq-board-"));
  const stub = path.join(dir, "stub.mjs");
  const summary = path.join(dir, "summary.md");
  fs.writeFileSync(stub, "console.error('boom'); process.exit(1);\n");
  const r = spawnSync("node", [script, "--owner", "o", "--project", "1", "--url", "https://x/y/issues/1", "--value", "Done"], {
    encoding: "utf8",
    env: { ...process.env, AIQ_GH: `node ${stub}`, GITHUB_STEP_SUMMARY: summary },
  });
  assert.equal(r.status, 1);
  assert.match(fs.readFileSync(summary, "utf8"), /^Board not updated: .*boom/m);
});

test("finish names an expired Claude login instead of a bare failure", async () => {
  const { spawnSync } = await import("node:child_process");
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aiq-finish-"));
  const res = path.join(dir, "result.json");
  const out = path.join(dir, "out");
  fs.writeFileSync(res, JSON.stringify({ type: "result", subtype: "success", result: "Failed to authenticate: this login reached its time limit. Run `claude auth login`" }));
  const run = (args) => { fs.writeFileSync(out, ""); spawnSync("node", [path.join(root, "bin/finish.mjs"), ...args], { env: { ...process.env, GITHUB_OUTPUT: out, GITHUB_STEP_SUMMARY: path.join(dir, "s") } }); return fs.readFileSync(out, "utf8"); };
  let o = run(["--exit", "0", "--result", res]);
  assert.match(o, /status=Failed/);
  assert.match(o, /reason=Claude is not logged in/);
  o = run(["--exit", "3", "--result", path.join(dir, "missing.json")]);
  assert.match(o, /reason=Claude is not logged in/);
});
