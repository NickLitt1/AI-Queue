// check-push.sh, keep-unpushed.sh, keep-transcript.sh: finished work must not get lost.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const read = (f) => fs.readFileSync(path.join(root, f), "utf8");
const gitEnv = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@t", GIT_CONFIG_GLOBAL: "/dev/null", AIQ_PUSH_RETRY_SECONDS: "0" };
const git = (cwd, ...a) => execFileSync("git", a, { cwd, encoding: "utf8", env: gitEnv, stdio: "pipe" }).trim();

/** A job's workspace: <ws>/repo is a clone of the bare "GitHub" repo, detached at main like actions/checkout. */
function fixture() {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "aiq-kw-")));
  const remote = path.join(base, "remote.git"), ws = path.join(base, "ws"), repo = path.join(ws, "repo"), out = path.join(base, "out");
  fs.mkdirSync(ws);
  fs.mkdirSync(out);
  git(base, "init", "-q", "--bare", "-b", "main", remote);
  git(ws, "clone", "-q", remote, "repo");
  git(repo, "checkout", "-q", "-b", "main");
  commit(repo, "first");
  git(repo, "push", "-q", "origin", "main");
  git(repo, "checkout", "-q", "--detach");
  return { base, remote, ws, repo, out };
}
function commit(dir, name) {
  fs.writeFileSync(path.join(dir, name), name);
  git(dir, "add", name);
  git(dir, "commit", "-qm", name);
  return git(dir, "rev-parse", "HEAD");
}
const sh = (script, args, env) => spawnSync("bash", [path.join(root, "bin", script), ...args], { encoding: "utf8", env: { ...gitEnv, ...env } });
const keep = (fx, auth = "app") => sh("keep-unpushed.sh", [fx.repo, auth], { AIQ_OUT_DIR: fx.out });
const unpushed = (fx) => {
  try { return fs.readFileSync(path.join(fx.out, "unpushed.txt"), "utf8").trim().split("\n"); } catch { return []; }
};

test("check-push: passes with access, creates nothing, and skips the repo's pre-push hook", () => {
  const fx = fixture();
  fs.mkdirSync(path.join(fx.repo, ".git/hooks"), { recursive: true });
  fs.writeFileSync(path.join(fx.repo, ".git/hooks/pre-push"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const r = sh("check-push.sh", [fx.repo, "o/r"], {});
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(git(fx.remote, "for-each-ref", "--format=%(refname)"), "refs/heads/main");
});

test("check-push: no access stops the job and says why; other failures aren't called a permission problem", () => {
  const fx = fixture(), bin = path.join(fx.base, "bin"), log = path.join(fx.base, "tries");
  fs.mkdirSync(bin);
  for (const [msg, want] of [["remote: Write access to repository not granted.", /can't push to o\/r/],
    ["fatal: could not read Username for 'https://github.com/o/r': terminal prompts disabled", /can't push to o\/r/],
    ["fatal: Could not resolve host: github.com", /push check for o\/r failed three times/]]) {
    fs.rmSync(log, { force: true });
    fs.writeFileSync(path.join(bin, "git"), `#!/bin/sh\necho x >> ${log}\necho "${msg}" >&2\nexit 128\n`, { mode: 0o755 });
    const out = path.join(fx.base, "gh-out");
    fs.writeFileSync(out, "");
    const r = sh("check-push.sh", [fx.repo, "o/r"], { PATH: `${bin}:${process.env.PATH}`, GITHUB_OUTPUT: out });
    assert.equal(r.status, 1);
    assert.match(fs.readFileSync(out, "utf8"), /^error=.*\n$/);
    assert.match(fs.readFileSync(out, "utf8"), want);
    assert.equal(fs.readFileSync(log, "utf8").trim().split("\n").length, 3);
  }
});

test("keep-unpushed: nothing to keep when every commit was pushed, also after a merge deleted the branch", () => {
  const fx = fixture();
  git(fx.repo, "switch", "-q", "-c", "done");
  commit(fx.repo, "a");
  git(fx.repo, "push", "-q", "origin", "done");
  git(fx.remote, "branch", "-D", "done");
  const r = keep(fx);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /nothing unpushed/);
  assert.deepEqual(fs.readdirSync(fx.out), []);
});

test("keep-unpushed: commits pushed by URL, which updates no tracking branch, count as pushed", () => {
  const fx = fixture();
  git(fx.repo, "switch", "-q", "-c", "by-url");
  commit(fx.repo, "a");
  git(fx.repo, "push", "-q", fx.remote, "by-url");
  assert.match(keep(fx).stdout, /nothing unpushed/);
});

test("keep-unpushed: saves branches, a detached HEAD and extra worktrees; the bundle restores them", () => {
  const fx = fixture();
  git(fx.repo, "switch", "-q", "-c", "feature/x");
  commit(fx.repo, "a");
  const tip = commit(fx.repo, "b");
  git(fx.repo, "checkout", "-q", "--detach", "origin/main");
  const detached = commit(fx.repo, "c");
  git(fx.repo, "worktree", "add", "-q", "-b", "wt", path.join(fx.ws, "extra"), "origin/main");
  const wt = commit(path.join(fx.ws, "extra"), "d");
  const r = keep(fx);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /::warning title=Unpushed commits::/);
  assert.deepEqual(unpushed(fx).sort(), [`detached-${detached.slice(0, 8)} ${detached} 1`, `feature/x ${tip} 2`, `wt ${wt} 1`].sort());
  assert.equal(git(fx.repo, "for-each-ref", "refs/aiq-kept"), "", "temporary refs are gone");
  const other = path.join(fx.base, "other");
  git(fx.base, "clone", "-q", fx.remote, other);
  git(other, "fetch", "-q", path.join(fx.out, "work.bundle"), "refs/aiq-kept/*:refs/heads/kept/*");
  const got = git(other, "for-each-ref", "--format=%(objectname)", "refs/heads/kept").split("\n");
  assert.deepEqual(got.sort(), [tip, detached, wt].sort());
});

test("keep-unpushed: with auth=host, another job's branch and worktree in the shared clone are left alone", () => {
  const fx = fixture();
  git(fx.repo, "worktree", "add", "-q", "-b", "other-job", path.join(fx.base, "elsewhere"), "origin/main");
  commit(path.join(fx.base, "elsewhere"), "theirs");
  git(fx.repo, "switch", "-q", "-c", "mine");
  const mine = commit(fx.repo, "a");
  assert.equal(keep(fx, "host").status, 0);
  assert.deepEqual(unpushed(fx), [`mine ${mine} 1`]);
});

test("keep-transcript: keeps the files privately, says where, and prunes only its own old folders", () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "aiq-kt-")), out = path.join(base, "out"), cache = path.join(base, "cache");
  fs.mkdirSync(out);
  fs.writeFileSync(path.join(out, "transcript.jsonl"), "{}\n");
  fs.writeFileSync(path.join(out, "result.json"), "{}");
  const env = { AIQ_OUT_DIR: out, AIQ_CACHE_DIR: cache, GITHUB_RUN_ID: "77", GITHUB_RUN_ATTEMPT: "2", RUNNER_NAME: "box-1", GITHUB_STEP_SUMMARY: path.join(base, "s.md") };
  const r = sh("keep-transcript.sh", [], env);
  assert.equal(r.status, 0, r.stderr);
  const kept = path.join(cache, "kept/77-2");
  assert.deepEqual(fs.readdirSync(kept).sort(), ["result.json", "transcript.jsonl.gz"]);
  assert.equal(fs.statSync(kept).mode & 0o077, 0);
  assert.match(fs.readFileSync(env.GITHUB_STEP_SUMMARY, "utf8"), /box-1.*kept\/77-2/);

  const old = new Date(Date.now() - 40 * 864e5);
  for (const d of ["12-1", "mine"]) {
    fs.mkdirSync(path.join(cache, "kept", d));
    fs.utimesSync(path.join(cache, "kept", d), old, old);
  }
  assert.equal(sh("keep-transcript.sh", ["prune"], { AIQ_CACHE_DIR: cache, AIQ_KEEP_DAYS: "30" }).status, 0);
  assert.deepEqual(fs.readdirSync(path.join(cache, "kept")).sort(), ["77-2", "mine"]);
});

test("agent-job.yml: the checks run where they help", () => {
  const wf = read(".github/workflows/agent-job.yml");
  const agent = wf.slice(wf.indexOf("  agent:\n    needs: queued"));
  const at = (name) => {
    const i = agent.indexOf(`      - name: ${name}\n`);
    assert.ok(i > 0, name);
    return i;
  };
  const order = ["Work item URL", "Fetch AI-Queue scripts", "App token", "Check out the target repo", "Check push access", '"Board: Running"', "Run agent",
    "Keep unpushed commits", "Result", "Upload transcript", "Keep the transcript on the runner", "Clean up", "Nobody was told"];
  assert.deepEqual(order.map(at), order.map(at).sort((a, b) => a - b));
  const step = (name) => agent.slice(at(name)).split(/\n(?= {6}- name: )/)[0];
  // A reviewer must not be able to push, so it must not be asked to.
  assert.match(step("Check push access"), /if: inputs\.check_push && inputs\.review_sha == ''/);
  assert.match(step("Keep the transcript on the runner"), /if: always\(\) && steps\.upload\.outcome == 'failure'/);
  assert.match(step("Nobody was told"), /if: always\(\) && steps\.finish\.outputs\.comment_failed == 'true'/);
  assert.match(step("Result"), /steps\.push\.outputs\.error/);
});
