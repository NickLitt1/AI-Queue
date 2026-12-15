import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const script = path.join(root, "bin/checkout-target.sh");
const gitEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@t",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@t",
};
const git = (cwd, ...a) => execFileSync("git", a, { cwd, encoding: "utf8", env: gitEnv }).trim();

/** A bare repo served at <base>/o/r.git: default branch "trunk" (two commits), branch "side" and tag "v1" at the first. */
function fixture() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "aiq-ct-"));
  const src = path.join(base, "src");
  fs.mkdirSync(src);
  git(src, "init", "-q", "-b", "trunk");
  fs.writeFileSync(path.join(src, "a.txt"), "one\n");
  git(src, "add", "a.txt");
  git(src, "commit", "-qm", "one");
  const first = git(src, "rev-parse", "HEAD");
  git(src, "tag", "v1");
  fs.writeFileSync(path.join(src, "a.txt"), "two\n");
  git(src, "commit", "-qam", "two");
  git(src, "branch", "side", first);
  fs.mkdirSync(path.join(base, "o"));
  execFileSync("git", ["clone", "-q", "--bare", src, path.join(base, "o", "r.git")]);
  return { base, first };
}

const run = (base, ...args) =>
  spawnSync("bash", [script, ...args], { encoding: "utf8", env: { ...gitEnv, AIQ_GIT_BASE: `file://${base}` } });

test("clones the default branch, then reuses the clone, cleans it and moves to a branch or tag", () => {
  const { base, first } = fixture();
  const dest = path.join(base, "work");
  let r = run(base, "o/r", dest);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.readFileSync(path.join(dest, "a.txt"), "utf8"), "two\n");

  fs.writeFileSync(path.join(dest, "junk"), "x");
  fs.writeFileSync(path.join(dest, "a.txt"), "edited\n");
  r = run(base, "o/r", dest, "side");
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /refreshing existing clone/);
  assert.equal(fs.existsSync(path.join(dest, "junk")), false);
  assert.equal(git(dest, "rev-parse", "HEAD"), first);

  r = run(base, "o/r", dest, "v1");
  assert.equal(r.status, 0, r.stderr);
  assert.equal(git(dest, "rev-parse", "HEAD"), first);
});

test("replaces a directory that holds something else", () => {
  const { base } = fixture();
  const dest = path.join(base, "work");
  fs.mkdirSync(dest);
  fs.writeFileSync(path.join(dest, "other"), "x");
  const r = run(base, "o/r", dest);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.existsSync(path.join(dest, "other")), false);
  assert.equal(fs.existsSync(path.join(dest, "a.txt")), true);
});

test("rejects bad repo and ref values", () => {
  const { base } = fixture();
  assert.equal(run(base, "o/r;rm -rf /", path.join(base, "w")).status, 2);
  assert.equal(run(base, "o/r", path.join(base, "w"), "$(id)").status, 2);
});
