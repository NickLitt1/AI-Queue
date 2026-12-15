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
