import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const deps = path.join(root, "bin/deps-cache.sh");
const cleanup = path.join(root, "bin/cleanup.sh");

/** A fake `npm` on PATH: `npm ci` writes node_modules/pkg/index.js and counts calls in <bin>/count. */
function setup() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "aiq-deps-"));
  const bin = path.join(base, "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(
    path.join(bin, "npm"),
    `#!/usr/bin/env bash\n[[ "$1" == ci ]] || exit 3\necho x >> "${bin}/count"\nrm -rf node_modules && mkdir -p node_modules/pkg node_modules/.cache && echo v1 > node_modules/pkg/index.js && echo tmp > node_modules/.cache/c\n`,
  );
  fs.chmodSync(path.join(bin, "npm"), 0o755);
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, AIQ_CACHE_DIR: path.join(base, "cache"), HOME: base };
  const repo = (name, lock = '{"lockfileVersion":3}') => {
    const d = path.join(base, name);
    fs.mkdirSync(d);
    fs.writeFileSync(path.join(d, "package-lock.json"), lock);
    return d;
  };
  const count = () => (fs.existsSync(path.join(bin, "count")) ? fs.readFileSync(path.join(bin, "count"), "utf8").split("\n").filter(Boolean).length : 0);
  return { base, env, repo, count };
}
const prepare = (s, dir, extra = {}) => spawnSync("bash", [deps, "prepare", dir], { encoding: "utf8", env: { ...s.env, ...extra } });

test("a miss installs once and stores; the next job with the same lockfile restores by hardlink", () => {
  const s = setup();
  const a = s.repo("a");
  let r = prepare(s, a);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim().split("\n").at(-1), "installed");
  assert.equal(s.count(), 1);

  const b = s.repo("b");
  r = prepare(s, b);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim().split("\n").at(-1), "restored");
  assert.equal(s.count(), 1, "no second install");
  const fa = fs.statSync(path.join(a, "node_modules/pkg/index.js"));
  const fb = fs.statSync(path.join(b, "node_modules/pkg/index.js"));
  assert.equal(fa.ino, fb.ino, "hardlinked, not copied");
  assert.equal(fs.existsSync(path.join(b, "node_modules/.cache")), false, ".cache is not stored");
});

test("a different lockfile is a different entry", () => {
  const s = setup();
  prepare(s, s.repo("a"));
  const r = prepare(s, s.repo("b", '{"lockfileVersion":3,"x":1}'));
  assert.equal(r.stdout.trim().split("\n").at(-1), "installed");
  assert.equal(s.count(), 2);
});

test("no lockfile, or AIQ_DEPS=0, does nothing", () => {
  const s = setup();
  const d = path.join(s.base, "plain");
  fs.mkdirSync(d);
  assert.equal(prepare(s, d).stdout.trim(), "none");
  assert.equal(prepare(s, s.repo("a"), { AIQ_DEPS: "0" }).stdout.trim(), "none");
  assert.equal(s.count(), 0);
});

test("prune drops entries unused for longer than AIQ_CACHE_DAYS", () => {
  const s = setup();
  prepare(s, s.repo("a"));
  const cache = path.join(s.env.AIQ_CACHE_DIR, "deps");
  const [entry] = fs.readdirSync(cache).filter((n) => !n.startsWith("."));
  const old = new Date(Date.now() - 20 * 86400e3);
  fs.utimesSync(path.join(cache, entry, ".used"), old, old);
  let r = spawnSync("bash", [deps, "prune"], { encoding: "utf8", env: { ...s.env, AIQ_CACHE_DAYS: "30" } });
  assert.equal(r.status, 0);
  assert.ok(fs.existsSync(path.join(cache, entry)), "kept: 20 < 30 days");
  r = spawnSync("bash", [deps, "prune"], { encoding: "utf8", env: { ...s.env, AIQ_CACHE_DAYS: "14" } });
  assert.match(r.stdout, /pruned/);
  assert.equal(fs.existsSync(path.join(cache, entry)), false);
});

test("cleanup (self mode) removes build output but keeps the clone, the cache, and recent sessions", () => {
  const s = setup();
  const d = s.repo("job");
  execFileSync("git", ["init", "-q"], { cwd: d });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "add", "package-lock.json"], { cwd: d });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "x"], { cwd: d });
  prepare(s, d);
  const slug = d.replace(/[^A-Za-z0-9]/g, "-");
  const sess = path.join(s.base, ".claude/projects", slug);
  fs.mkdirSync(sess, { recursive: true });
  fs.writeFileSync(path.join(sess, "new.jsonl"), "{}");
  fs.writeFileSync(path.join(sess, "old.jsonl"), "{}");
  const old = new Date(Date.now() - 30 * 86400e3);
  fs.utimesSync(path.join(sess, "old.jsonl"), old, old);

  // Grok sessions are directories: a stale one goes whole, one with any recent file stays whole.
  const gsess = path.join(s.base, ".grok/sessions", encodeURIComponent(d));
  for (const n of ["stale", "used"]) {
    fs.mkdirSync(path.join(gsess, n), { recursive: true });
    fs.writeFileSync(path.join(gsess, n, "a"), "");
    fs.utimesSync(path.join(gsess, n, "a"), old, old);
  }
  fs.writeFileSync(path.join(gsess, "used", "b"), "");

  const r = spawnSync("bash", [cleanup, "self", d], { encoding: "utf8", env: { ...s.env, GROK_HOME: "" } });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.existsSync(path.join(d, "node_modules")), false);
  assert.deepEqual(fs.readdirSync(gsess), ["used"]);
  assert.deepEqual(fs.readdirSync(path.join(gsess, "used")), ["a", "b"]);
  assert.ok(fs.existsSync(path.join(d, "package-lock.json")), "tracked files stay");
  const cache = path.join(s.env.AIQ_CACHE_DIR, "deps");
  assert.equal(fs.readdirSync(cache).filter((n) => !n.startsWith(".")).length, 1, "cache entry stays");
  const cached = fs.readdirSync(cache).find((n) => !n.startsWith("."));
  assert.ok(fs.existsSync(path.join(cache, cached, "node_modules/pkg/index.js")), "cached files survive the repo's cleanup");
  assert.deepEqual(fs.readdirSync(sess), ["new.jsonl"]);
  assert.match(r.stdout, /pruned 1 agent session file/);
});
