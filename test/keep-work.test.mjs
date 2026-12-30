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
const keep = (fx, auth = "app", env = {}) => sh("keep-unpushed.sh", [fx.repo, auth],
  { AIQ_OUT_DIR: fx.out, AIQ_CACHE_DIR: path.join(fx.base, "cache"), GITHUB_RUN_ID: "77", GITHUB_RUN_ATTEMPT: "1", ...env });
const state = (fx) => fs.readFileSync(path.join(fx.out, "unpushed-state"), "utf8").trim();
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
    ["ERROR: This repository was archived so it is read-only.", /can't push to o\/r/],
    ["fatal: unable to access 'https://github.com/o/archived-data/': Could not resolve host: github.com", /push check for o\/r failed three times/]]) {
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
  assert.equal(state(fx), "artifact");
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

test("keep-unpushed: commits that look like they hold a secret stay on the runner, off the artifact", () => {
  // Built here, so this file holds no secret shape itself.
  const token = `ghp_${"a1".repeat(15)}`;
  const cases = {
    "a token in a file": (d) => add(d, "config.txt", `key=${token}\n`),
    "a token in a commit message": (d) => git(d, "commit", "-q", "--allow-empty", "-m", `use ${token}`),
    "a .env file": (d) => add(d, "api/.env", "PASSWORD=hunter2\n"),
    "a token added, then removed": (d) => { add(d, "t", token); git(d, "rm", "-q", "t"); git(d, "commit", "-qm", "rm"); },
  };
  const add = (d, file, body) => {
    fs.mkdirSync(path.dirname(path.join(d, file)), { recursive: true });
    fs.writeFileSync(path.join(d, file), body);
    git(d, "add", "-f", file);
    git(d, "commit", "-qm", "add");
  };
  for (const [name, make] of Object.entries(cases)) {
    const fx = fixture();
    git(fx.repo, "switch", "-q", "-c", "feat");
    make(fx.repo);
    const r = keep(fx);
    const kept = path.join(fx.base, "cache/kept/77-1");
    assert.equal(r.status, 0, r.stderr);
    assert.ok(!fs.existsSync(path.join(fx.out, "work.bundle")), name);
    assert.equal(state(fx), `runner ${kept}`, name);
    assert.equal(fs.statSync(kept).mode & 0o077, 0, name);
    git(fx.repo, "bundle", "verify", "-q", path.join(kept, "work.bundle"));
    assert.ok(!r.stdout.includes(token), name);
  }
  const fx = fixture();
  git(fx.repo, "switch", "-q", "-c", "feat");
  add(fx.repo, ".env.example", "PASSWORD=\n");
  keep(fx);
  assert.equal(state(fx), "artifact");
});

test("keep-unpushed: a bundle that can't be written is recorded as failed", () => {
  const fx = fixture(), bin = path.join(fx.base, "bin");
  git(fx.repo, "switch", "-q", "-c", "feat");
  const tip = commit(fx.repo, "a");
  const real = execFileSync("bash", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "git"), `#!/bin/sh\ncase " $* " in *" bundle create "*) exit 1;; esac\nexec ${real} "$@"\n`, { mode: 0o755 });
  const r = keep(fx, "app", { PATH: `${bin}:${process.env.PATH}` });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(unpushed(fx), [`feat ${tip} 1`]);
  assert.equal(state(fx), "failed");
  assert.match(r.stdout, /saving them failed/);
});

test("keep-unpushed: a tag GitHub doesn't have is not a push; one it has is", () => {
  const fx = fixture();
  git(fx.repo, "switch", "-q", "-c", "release");
  const tip = commit(fx.repo, "a");
  git(fx.repo, "tag", "-a", "-m", "v1", "v1");
  keep(fx);
  assert.deepEqual(unpushed(fx), [`release ${tip} 1`]);
  git(fx.repo, "push", "-q", "origin", "v1");
  assert.match(keep(fx).stdout, /nothing unpushed/);
});

test("keep-unpushed: a detached HEAD in a worktree outside the workspace is saved", () => {
  const fx = fixture(), outside = path.join(fx.base, "outside");
  git(fx.repo, "worktree", "add", "-q", "--detach", outside, "origin/main");
  const tip = commit(outside, "a");
  keep(fx);
  assert.deepEqual(unpushed(fx), [`detached-${tip.slice(0, 8)} ${tip} 1`]);
});

test("keep-unpushed: with auth=host, finds a branch left behind and one in a worktree outside the workspace", () => {
  const fx = fixture(), cache = path.join(fx.base, "hostcache");
  // The real host layout: the job's checkout is a worktree of a shared bare clone.
  const job = path.join(fx.base, "job", "repo"), other = path.join(fx.base, "other-job"), extra = path.join(fx.base, "extra");
  git(fx.base, "clone", "-q", "--bare", fx.remote, cache);
  git(cache, "config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*");
  git(cache, "fetch", "-q", "origin");
  git(cache, "worktree", "add", "-q", "--detach", job, "main");
  git(cache, "worktree", "add", "-q", "-b", "theirs", other, "main");
  commit(other, "theirs");
  git(job, "switch", "-q", "-c", "feat");
  const feat = commit(job, "a");
  git(job, "checkout", "-q", "--detach", "origin/main");
  git(job, "worktree", "add", "-q", "-b", "side", extra, "origin/main");
  const side = commit(extra, "b");
  // The agent keeps working there, so far more than a pipe holds names the path after the match.
  const later = `${JSON.stringify({ command: `cat ${extra}/b`, output: "x".repeat(1000) })}\n`.repeat(1000);
  fs.writeFileSync(path.join(fx.out, "transcript.jsonl"), `${JSON.stringify({ command: `git worktree add -b side ${extra}` })}\n${later}`);
  const r = keep({ ...fx, repo: job }, "host");
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(unpushed(fx).sort(), [`feat ${feat} 1`, `side ${side} 1`]);
});

test("cleanup: an empty repo/ under a parent repository leaves the parent alone", () => {
  const fx = fixture(), dir = path.join(fx.repo, "nested", "repo");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(fx.repo, "first"), "uncommitted");
  const r = sh("cleanup.sh", ["app", dir], { HOME: fx.base, AIQ_CACHE_DIR: path.join(fx.base, "cache") });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.readFileSync(path.join(fx.repo, "first"), "utf8"), "uncommitted");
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
  // Without this job's checkout, repo/ is missing or an earlier job's clone: nothing may run in it.
  const checkedOut = "steps.checkout.outcome == 'success' || steps.clone.outcome == 'success'";
  assert.ok(step('"Board: final column"').includes(`working-directory: \${{ (${checkedOut}) && 'repo' || '.' }}\n`));
  assert.ok(step("Repo finish hook").includes(`(${checkedOut})`));
  assert.doesNotMatch(step("Work item URL"), /mkdir[^\n]*\/repo/);
});
