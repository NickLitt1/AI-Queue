// Issue pickup: which labelled issue may start a job, and why the others wait.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { closedIssues } from "../lib/close-keywords.mjs";
import { decidePickup, hasRun, inOrder, jobsOf, parsePickup, pickupJobId } from "../lib/pickup.mjs";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const T = (h) => `2026-05-01T${String(h).padStart(2, "0")}:00:00Z`;
const person = { login: "ann", type: "User" };
const outsider = { login: "eve", type: "User" };
const bot = { login: "my-app[bot]", type: "Bot" };
const labeled = (h, actor = person, name = "ai:ready", event = "labeled") => ({ event, created_at: T(h), actor, label: { name } });
const pr = (number, body, { state = "closed", merged = null, repo = "o/r" } = {}) => ({
  event: "cross-referenced",
  source: { issue: { number, state, body, repository: { full_name: repo }, pull_request: { merged_at: merged } } },
});
const comment = (body, user = person) => ({ event: "commented", body, user });
const cfg = (set = {}) => parsePickup(JSON.stringify({ "o/r": set })).repos[0].cfg;
const decide = ({ set, labels = ["ai:ready"], body = "", author = person, timeline = [labeled(1)], titles = [], refs = {}, now = new Date(T(12)) } = {}) =>
  decidePickup({ repo: "o/r", cfg: cfg(set), issue: { number: 7, body, labels, user: author }, timeline, titles, manages: (l) => l === "ann", lookup: (n) => refs[n], now });

test("starts on a person's label, not on one a bot added", () => {
  assert.deepEqual(decide(), { start: pickupJobId(7, T(1)), by: "ann" });
  assert.match(decide({ timeline: [labeled(1, bot)] }).wait, /added by my-app\[bot\], not by a person/);
  // Only the label that is on it now counts.
  assert.match(decide({ timeline: [labeled(1), labeled(2, person, "ai:ready", "unlabeled"), labeled(3, bot)] }).wait, /not by a person/);
  assert.equal(decide({ timeline: [labeled(1, bot), labeled(2, bot, "ai:ready", "unlabeled"), labeled(3)] }).by, "ann");
  assert.match(decide({ timeline: [] }).wait, /can't tell who added/);
  assert.match(decide({ timeline: [labeled(1), labeled(2, person, "ai:ready", "unlabeled")] }).wait, /can't tell/);
  // An issue form adds its labels in the name of whoever opens the issue.
  assert.match(decide({ timeline: [labeled(1, outsider)] }).wait, /added by eve, who can't manage issues here/);
  // A repo may trust one bot by name; any other stays refused.
  assert.equal(decide({ set: { labelers: ["My-App[bot]"] }, timeline: [labeled(1, bot)] }).by, "my-app[bot]");
  assert.match(decide({ set: { labelers: ["other[bot]"] }, timeline: [labeled(1, bot)] }).wait, /not by a person/);
});

test("the job id stays the same until the label is added again", () => {
  const first = decide().start;
  assert.equal(decide({ timeline: [labeled(1), comment("hello")] }).start, first);
  assert.notEqual(decide({ timeline: [labeled(1), labeled(2, person, "ai:ready", "unlabeled"), labeled(3)] }).start, first);
  assert.match(first, /^aiq-issue-7-[a-z0-9]+$/);
});

test("hold labels keep it waiting: AI-Queue's own and the repo's", () => {
  for (const l of ["hold", "hold-for-ann", "do-not-merge", "ai-queue-off", "Blocked"])
    assert.match(decide({ labels: ["ai:ready", l] }).wait, /^label /, l);
  assert.match(decide({ set: { hold: ["needs-info"] }, labels: ["ai:ready", "needs-info"] }).wait, /label needs-info/);
});

test("waits for its job, its open PR and after its merged fix", () => {
  assert.match(decide({ titles: ["agent o/r #7 [agent=claude]"] }).wait, /a job is running/);
  assert.ok(decide({ titles: ["agent o/r #77 [agent=claude]", "agent o/other #7"] }).start);
  assert.match(decide({ timeline: [labeled(1), pr(9, "Fixes #7", { state: "open" })] }).wait, /PR #9 is open/);
  assert.match(decide({ timeline: [labeled(1), pr(9, "Closes #7", { merged: T(2) })] }).wait, /fixed by PR #9/);
  // Labelled again after the merge: there is more to do.
  assert.ok(decide({ timeline: [pr(9, "Closes #7", { merged: T(1) }), labeled(2)] }).start);
  // Closed without merging, only mentioned, said not to close it, or in another repo.
  for (const p of [pr(9, "Fixes #7"), pr(9, "Part of #7", { merged: T(2) }), pr(9, "Does not fix #7", { merged: T(2) }), pr(9, "Fixes #7", { merged: T(2), repo: "o/fork" })])
    assert.ok(decide({ timeline: [labeled(1), p] }).start);
});

test("waits for what it starts after, and says what", () => {
  const open = { state: "open", isPr: true, merged: false };
  const merged = { state: "closed", isPr: true, merged: true };
  const body = "Do it.\n\nStarts after: #5 merged";
  assert.match(decide({ body, refs: { 5: open } }).wait, /#5 still open/);
  assert.match(decide({ body }).wait, /#5 not read/);
  assert.match(decide({ body: "Starts after: soon" }).wait, /unparseable/);
  assert.ok(decide({ body, refs: { 5: merged } }).start);
  // In a comment: only from someone who can change the repo.
  assert.match(decide({ timeline: [labeled(1), comment("After #5")], refs: { 5: open } }).wait, /#5 still open/);
  assert.ok(decide({ timeline: [labeled(1), comment("After #5", outsider)], refs: { 5: open } }).start);
  // A bot's comment can make it wait, but not lift a hold.
  assert.match(decide({ timeline: [labeled(1), comment("After #5", bot)], refs: { 5: open } }).wait, /#5 still open/);
  assert.match(decide({ timeline: [labeled(1), comment("After #5; releases: hold", bot)], labels: ["ai:ready", "hold"], refs: { 5: merged } }).wait, /label hold/);
  // An outsider's own issue may ask to wait.
  assert.match(decide({ body, author: outsider, refs: { 5: open } }).wait, /#5 still open/);
  // `releases: hold` lifts that one label, once the wait is over.
  const lifts = { body: `${body}; releases: hold`, labels: ["ai:ready", "hold"] };
  assert.match(decide({ ...lifts, refs: { 5: open } }).wait, /#5 still open/);
  assert.ok(decide({ ...lifts, refs: { 5: merged } }).start);
  assert.match(decide({ ...lifts, author: outsider, refs: { 5: merged } }).wait, /label hold/);
  assert.ok(decide({ ...lifts, author: outsider, timeline: [labeled(1), comment(lifts.body)], refs: { 5: merged } }).start);
  assert.match(decide({ body, labels: ["ai:ready", "hold"], refs: { 5: merged } }).wait, /label hold/);
  assert.match(decide({ ...lifts, labels: ["ai:ready", "hold", "blocked"], refs: { 5: merged } }).wait, /label hold, blocked/);
});

test("order: the priority labels, then the oldest; jobs are counted per repo, without reviews", () => {
  const it = (number, ...labels) => ({ number, labels });
  assert.deepEqual(inOrder([it(4), it(3, "P2"), it(2), it(9, "P1", "P2")], { priority: ["p1", "P2"] }).map((i) => i.number), [9, 3, 2, 4]);
  const titles = ["ship o/r #1 [agent=auto]", "agent O/R [agent=claude]", "review o/r PR #2 round 1", "ship o/r2 #1", "watch"];
  assert.equal(jobsOf(titles, "o/r"), 2);
  // A skill may be called review.
  assert.equal(jobsOf(["review o/r #7 [agent=auto]", "review o/r PR #7 [agent=auto]"], "o/r"), 2);
  assert.equal(hasRun(titles, "o/r", 1), true);
});

test("a repo with a setting that isn't understood is left out", () => {
  const { repos, problems } = parsePickup(JSON.stringify({
    "o/ok": {}, "o/typo": { holds: ["x"] }, "o/max": { max: 0 }, "o/list": { hold: "x" }, "o/skill": { skill: "a b" }, "no-slash": {}, "o/null": null,
  }));
  assert.deepEqual(repos.map((r) => r.repo), ["o/ok"]);
  assert.equal(problems.length, 6);
  assert.match(problems[0], /o\/typo: unknown setting 'holds'/);
  assert.match(parsePickup("{").problems[0], /not valid JSON/);
  assert.match(parsePickup("[]").problems[0], /must be an object/);
  assert.deepEqual(parsePickup("").repos, []);
});

test("closing words: every form GitHub knows, and not in code, a comment or a PR that says it doesn't", () => {
  const closes = (body) => closedIssues(body, "o/r.x");
  assert.deepEqual(closes("Fixes #1, closes: #2 and #3\nresolved #4"), [1, 2, 3, 4]);
  assert.deepEqual(closes("Fixes O/r.x#7. Closes https://github.com/o/r.x/issues/8"), [7, 8]);
  for (const body of ["Fixes o/other#7", "Fixes o/rzx#7", "Fixes x/o/r.x#7", "Refs #7", "This does **not** close #7", "<!-- Fixes #7 -->", "`Fixes #7`", "```\nFixes #7\n```"])
    assert.deepEqual(closes(body), [], body);
});

/** A fake `gh` on PATH: api paths from `routes`, 404 for the rest; every call is recorded. */
function pickup(routes, repos) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aiq-pickup-"));
  const log = path.join(dir, "calls");
  fs.writeFileSync(path.join(dir, "routes.json"), JSON.stringify(routes));
  fs.writeFileSync(path.join(dir, "gh"), `#!/usr/bin/env node
const fs=require("fs");const a=process.argv.slice(2);fs.appendFileSync(${JSON.stringify(log)},a.join(" ")+"\\n");
const r=JSON.parse(fs.readFileSync(${JSON.stringify(path.join(dir, "routes.json"))},"utf8"));
const k=Object.keys(r).find((k)=>a[1].startsWith(k));
if(!k){console.error("gh: Not Found (HTTP 404)");process.exit(1)}
if(r[k]==="down"){console.error("gh: HTTP 502");process.exit(1)}
for(const x of r[k])console.log(JSON.stringify(x));
`);
  fs.chmodSync(path.join(dir, "gh"), 0o755);
  const r = spawnSync("node", [path.join(root, "bin/pickup.mjs"), "--control", "o/ops", "--repos", JSON.stringify(repos)], {
    encoding: "utf8", env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, GITHUB_STEP_SUMMARY: path.join(dir, "sum.md") },
  });
  const read = (f) => (fs.existsSync(f) ? fs.readFileSync(f, "utf8") : "");
  return { ...r, calls: read(log).split("\n").filter(Boolean), summary: read(path.join(dir, "sum.md")) };
}
const runs = { "repos/o/ops/actions/runs?status=": [], "repos/o/r/collaborators/ann/permission": [true], "repos/o/r/collaborators/eve/permission": [false] };
const issues = (...list) => ({ "repos/o/r/issues?": list.map(([number, ...labels]) => ({ number, body: "", user: { login: "ann" }, labels: ["ai:ready", ...labels] })) });

test("the command reports, keeps to `max`, and only ever reads", () => {
  const r = pickup({ ...runs, ...issues([1], [2, "P0"], [3, "hold-x"]), "repos/o/r/issues/1/": [labeled(1)], "repos/o/r/issues/2/": [labeled(1)] }, { "o/r": { priority: ["P0"] } });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /o\/r#2: would start: agent job aiq-issue-2-\w+, approved by ann/);
  assert.match(r.stdout, /o\/r#1: waits: o\/r already has 1 at once/);
  assert.match(r.stdout, /o\/r#3: waits: label hold-x/);
  assert.match(r.summary, /\| o\/r#2 \| would start \|/);
  assert.ok(!r.calls.some((c) => !c.startsWith("api repos/") || / (-X|--method|-f|-F|--input|--field|--raw-field)\b/.test(c)), r.calls.join("\n"));
  // #3 is held by its label: its history isn't read. A repo that isn't listed never is.
  assert.ok(!r.calls.some((c) => c.includes("issues/3/")));
  assert.ok(r.calls.every((c) => /^api repos\/o\/(r|ops)\//.test(c)));
});

test("what can't be read starts nothing and fails the run", () => {
  const down = pickup({ "repos/o/ops/actions/runs?status=": "down", ...issues([1]) }, { "o/r": {} });
  assert.equal(down.status, 1);
  assert.match(down.stdout, /nothing is picked/);
  assert.ok(!down.stdout.includes("would start"));
  const one = pickup({ ...runs, ...issues([1], [2]), "repos/o/r/issues/1/": "down", "repos/o/r/issues/2/": [labeled(1)] }, { "o/r": {} });
  assert.equal(one.status, 1);
  assert.match(one.stdout, /::warning title=pickup::o\/r#1/);
  assert.match(one.stdout, /o\/r#2: would start/);
  const who = (permission) => pickup({ ...runs, ...permission, ...issues([1]), "repos/o/r/issues/1/": [labeled(1, { login: "zoe", type: "User" })] }, { "o/r": {} });
  const unknown = who({ "repos/o/r/collaborators/zoe/permission": "down" });
  assert.equal(unknown.status, 1);
  assert.match(unknown.stdout, /can't read what zoe may do/);
  // No such account any more.
  assert.match(who({}).stdout, /o\/r#1: waits: ai:ready was added by zoe, who can't manage issues here/);
});
