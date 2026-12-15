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
  GIT_CONFIG_GLOBAL: "/dev/null",
};
const git = (cwd, ...a) => execFileSync("git", a, { cwd, encoding: "utf8", env: gitEnv }).trim();

/**
 * "GitHub" is a bare repo at <base>/o/r.git: default branch "trunk" (two commits), branch "side"
 * and tag "v1" at the first commit. Each fixture has its own cache dir.
 */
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
  const remote = path.join(base, "o", "r.git");
  execFileSync("git", ["clone", "-q", "--bare", src, remote]);
  return { base, first, remote, cache: path.join(base, "cache") };
}

const run = (fx, args, extraEnv = {}) =>
  spawnSync("bash", [script, ...args], {
    encoding: "utf8",
    env: { ...gitEnv, AIQ_GIT_BASE: `file://${fx.base}`, AIQ_CACHE_DIR: fx.cache, ...extraEnv },
  });

test("first job clones into the host cache and gets a worktree at the default branch", () => {
  const fx = fixture();
  const dest = path.join(fx.base, "job1");
  const r = run(fx, ["o/r", dest]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /cloning o\/r into the host cache/);
  assert.equal(fs.readFileSync(path.join(dest, "a.txt"), "utf8"), "two\n");
  assert.ok(fs.statSync(path.join(dest, ".git")).isFile(), "a worktree has a .git file");
  assert.ok(fs.existsSync(path.join(fx.cache, "git/o/r.git")));
});

test("later jobs reuse the cache, start clean, and can start from a branch, tag or SHA", () => {
  const fx = fixture();
  const dest = path.join(fx.base, "job");
  assert.equal(run(fx, ["o/r", dest]).status, 0);
  fs.writeFileSync(path.join(dest, "junk"), "x");

  let r = run(fx, ["o/r", dest, "side"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /using the host cache/);
  assert.equal(fs.existsSync(path.join(dest, "junk")), false);
  assert.equal(git(dest, "rev-parse", "HEAD"), fx.first);

  for (const ref of ["v1", fx.first]) {
    r = run(fx, ["o/r", dest, ref]);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(git(dest, "rev-parse", "HEAD"), fx.first);
  }
  assert.notEqual(run(fx, ["o/r", dest, "no-such-branch"]).status, 0);
});

test("new commits on the remote arrive with the next job's fetch", () => {
  const fx = fixture();
  const dest = path.join(fx.base, "job");
  assert.equal(run(fx, ["o/r", dest]).status, 0);
  const tmp = path.join(fx.base, "pusher");
  execFileSync("git", ["clone", "-q", fx.remote, tmp]);
  fs.writeFileSync(path.join(tmp, "a.txt"), "three\n");
  git(tmp, "commit", "-qam", "three");
  git(tmp, "push", "-q", "origin", "trunk");
  assert.equal(run(fx, ["o/r", dest]).status, 0);
  assert.equal(fs.readFileSync(path.join(dest, "a.txt"), "utf8"), "three\n");
});

test("a plain push of the agent's branch pushes only that branch", () => {
  const fx = fixture();
  const dest = path.join(fx.base, "job");
  assert.equal(run(fx, ["o/r", dest]).status, 0);
  git(dest, "switch", "-q", "-c", "agent-fix");
  fs.writeFileSync(path.join(dest, "b.txt"), "b\n");
  git(dest, "add", "b.txt");
  git(dest, "commit", "-qm", "fix");
  execFileSync("git", ["push", "-q"], { cwd: dest, env: gitEnv }); // push.autoSetupRemote
  const heads = git(fx.remote, "for-each-ref", "--format=%(refname:short)", "refs/heads").split("\n").sort();
  assert.deepEqual(heads, ["agent-fix", "side", "trunk"]);
});

test("seeds the cache from a matching local clone, then fetches from the remote", () => {
  const fx = fixture();
  const seed = path.join(fx.base, "seed");
  execFileSync("git", ["clone", "-q", fx.remote, seed]);
  // Make the seed's origin look like the real remote for o/r.
  git(seed, "remote", "set-url", "origin", "https://github.com/o/r.git");
  const r = run(fx, ["o/r", path.join(fx.base, "job")], { AIQ_GIT_SEEDS: `/nonexistent:${seed}` });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /seeding the cache for o\/r from a local clone/);
  const url = git(path.join(fx.cache, "git/o/r.git"), "remote", "get-url", "origin");
  assert.equal(url, `file://${fx.base}/o/r.git`);
});

test("--remove drops the worktree and leaves the cache", () => {
  const fx = fixture();
  const dest = path.join(fx.base, "job");
  assert.equal(run(fx, ["o/r", dest]).status, 0);
  assert.equal(run(fx, ["--remove", dest]).status, 0);
  assert.equal(fs.existsSync(dest), false);
  assert.ok(fs.existsSync(path.join(fx.cache, "git/o/r.git")));
  assert.equal(git(path.join(fx.cache, "git/o/r.git"), "worktree", "list").split("\n").length, 1);
});

test("replaces a directory that holds something else; rejects bad input", () => {
  const fx = fixture();
  const dest = path.join(fx.base, "job");
  fs.mkdirSync(dest);
  fs.writeFileSync(path.join(dest, "other"), "x");
  assert.equal(run(fx, ["o/r", dest]).status, 0);
  assert.equal(fs.existsSync(path.join(dest, "other")), false);
  assert.equal(run(fx, ["o/r;rm -rf /", dest]).status, 2);
  assert.equal(run(fx, ["o/r", dest, "$(id)"]).status, 2);
});
