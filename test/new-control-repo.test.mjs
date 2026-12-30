import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const AGENT = ".github/workflows/agent.yml";

/** A fake GitHub: `gh` keeps the variables in a file, and git's github.com is a local folder. */
function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aiq-ncr-"));
  const bare = path.join(dir, "gh", "me", "ops.git");
  const vars = path.join(dir, "vars.json");
  fs.writeFileSync(vars, "{}");
  fs.writeFileSync(path.join(dir, "gh.mjs"), `import fs from "node:fs"; import { execFileSync } from "node:child_process";
const a = process.argv.slice(2), bare = ${JSON.stringify(bare)}, file = ${JSON.stringify(vars)};
const vars = JSON.parse(fs.readFileSync(file, "utf8"));
if (a[0] === "repo" && a[1] === "view") { if (!fs.existsSync(bare)) process.exit(1); console.log("PRIVATE"); }
if (a[0] === "repo" && a[1] === "create") execFileSync("git", ["init", "-q", "--bare", "-b", "main", bare]);
if (a[0] === "variable") { if (a[1] === "set") vars[a[2]] = a[a.indexOf("--body") + 1]; else delete vars[a[2]]; fs.writeFileSync(file, JSON.stringify(vars)); }
`);
  fs.mkdirSync(path.join(dir, "path"));
  fs.writeFileSync(path.join(dir, "path", "gh"), `#!/bin/sh\nexec "${process.execPath}" "${dir}/gh.mjs" "$@"\n`, { mode: 0o755 });
  const env = {
    ...process.env, PATH: `${dir}/path:${process.env.PATH}`, GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t",
    GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: `url.${dir}/gh/.insteadOf`, GIT_CONFIG_VALUE_0: "https://github.com/",
  };
  const git = (...a) => execFileSync("git", a, { env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  return {
    run: (...a) => spawnSync("bash", [path.join(root, "bin/new-control-repo.sh"), "--repo", "me/ops", ...a], { env, encoding: "utf8" }),
    vars: () => JSON.parse(fs.readFileSync(vars, "utf8")),
    head: () => git("-C", bare, "rev-parse", "main"),
    show: (f) => git("-C", bare, "show", `main:${f}`),
    remove(f, message) {
      const w = fs.mkdtempSync(path.join(dir, "w-"));
      git("clone", "-q", bare, w);
      git("-C", w, "rm", "-q", f);
      git("-C", w, "commit", "-qm", message);
      git("-C", w, "push", "-q", "origin", "HEAD");
    },
    /** Someone changes a file in the control repo. */
    commit(f, change, message = "edit") {
      const w = fs.mkdtempSync(path.join(dir, "w-"));
      git("clone", "-q", bare, w);
      fs.writeFileSync(path.join(w, f), change(fs.readFileSync(path.join(w, f), "utf8")));
      git("-C", w, "commit", "-qam", message);
      git("-C", w, "push", "-q", "origin", "HEAD");
    },
  };
}
const ok = (r) => assert.equal(r.status, 0, r.stdout + r.stderr);

test("a rerun keeps the settings no option names", () => {
  const s = setup();
  const first = s.run("--allowed", "me/a", "--project-owner", "me", "--project-number", "3", "--runner-labels", '["x"]');
  ok(first);
  assert.match(first.stdout, /Next:/);
  const all = { AIQ_ALLOWED_REPOS: "me/a", AIQ_PROJECT_OWNER: "me", AIQ_PROJECT_NUMBER: "3", AIQ_RUNNER_LABELS: '["x"]' };
  assert.deepEqual(s.vars(), all);
  const again = s.run();
  ok(again);
  assert.match(again.stdout, /allowed repos: unchanged[\s\S]*board: unchanged[\s\S]*runner labels: unchanged/);
  assert.deepEqual(s.vars(), all);
  ok(s.run("--allowed", "me/a,me/b"));
  assert.deepEqual(s.vars(), { ...all, AIQ_ALLOWED_REPOS: "me/a,me/b" });
  ok(s.run("--allowed", ""));
  assert.equal(s.vars().AIQ_ALLOWED_REPOS, undefined, "an empty value clears it");
});

test("an edited template file stops an update before anything changes, until --overwrite", () => {
  const s = setup();
  ok(s.run("--allowed", "me/a"));
  s.commit(AGENT, (t) => `${t}# mine\n`);
  const head = s.head();
  for (const extra of [[], ["--dry-run"]]) {
    const r = s.run("--allowed", "me/b", ...extra);
    assert.equal(r.status, 4, r.stdout + r.stderr);
    assert.match(r.stdout, /agent\.yml[\s\S]*-# mine/);
    assert.deepEqual([s.head(), s.vars().AIQ_ALLOWED_REPOS], [head, "me/a"]);
  }
  ok(s.run("--overwrite"));
  assert.equal(s.show(AGENT), fs.readFileSync(path.join(root, "template/control-repo", AGENT), "utf8").trim());
});

test("a board number needs its owner, and a rerun that sets a board says what it needs", () => {
  const s = setup();
  ok(s.run("--project-owner", "org", "--project-number", "3"));
  const bad = s.run("--project-number", "5");
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /needs --project-owner/);
  assert.deepEqual(s.vars(), { AIQ_PROJECT_OWNER: "org", AIQ_PROJECT_NUMBER: "3" });
  const r = s.run("--project-owner", "org", "--project-number", "5");
  ok(r);
  assert.match(r.stdout, /org #5 is set[\s\S]*AIQ_BOARD_TOKEN/);
  assert.equal(s.vars().AIQ_PROJECT_NUMBER, "5");
});

test("a removed template file counts as edited, one that is new in the template doesn't", () => {
  const s = setup();
  ok(s.run());
  s.remove(AGENT, "AI-Queue control repo template (abc1234)");
  ok(s.run());
  s.remove(AGENT, "not wanted");
  const r = s.run();
  assert.equal(r.status, 4);
  assert.match(r.stdout, /agent\.yml \(removed\)/);
});

test("a file that is only older than the template is updated; a dry run changes nothing", () => {
  const s = setup();
  ok(s.run());
  // As an earlier version of this script left it.
  s.commit(AGENT, (t) => t.replace("name: agent\n", "name: old\n"), "AI-Queue control repo template (abc1234)");
  const head = s.head();
  const dry = s.run("--dry-run");
  ok(dry);
  assert.match(dry.stdout, /agent\.yml/);
  assert.equal(s.head(), head);
  ok(s.run());
  assert.match(s.show(AGENT), /^name: agent$/m);
});

test("without a commit by this script, a different file counts as edited", () => {
  const s = setup();
  ok(s.run());
  s.commit(AGENT, (t) => `${t}# mine\n`, "AI-Queue control repo template (abc1234): and my own change");
  assert.equal(s.run().status, 4);
});
