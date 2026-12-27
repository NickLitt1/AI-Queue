// Issue #59: a second App for repos under another owner. Runs the real "Resolve target" script
// from agent-job.yml under bash and checks which App the "App token" step would mint from.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

const wf = readFileSync(new URL("../.github/workflows/agent-job.yml", import.meta.url), "utf8");
const steps = wf.split(/\n(?= {6}- name: )/);
const step = (name) => steps.find((s) => s.startsWith(`      - name: ${name}\n`) || s.includes(`\n      - name: ${name}\n`));

// The step's `run: |` block, de-indented.
function runBlock(name) {
  const s = step(name);
  assert.ok(s, name);
  const lines = s.split("\n");
  const i = lines.findIndex((l) => /^ {8}run: \|$/.test(l));
  assert.ok(i >= 0, `${name} has a run block`);
  const body = [];
  for (const l of lines.slice(i + 1)) {
    if (l.trim() === "") { body.push(""); continue; }
    if (!l.startsWith("          ")) break;
    body.push(l.slice(10));
  }
  return body.join("\n");
}

function resolve(env) {
  const out = join(mkdtempSync(join(tmpdir(), "aiq-owner-")), "out");
  const r = spawnSync("bash", ["-e", "-c", runBlock("Resolve target")], {
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      GITHUB_OUTPUT: out,
      GITHUB_REPOSITORY: "acme-org/control",
      TARGET_REF: "",
      ALLOWED: "",
      HAS_APP: "true",
      HAS_OWNER_APP: "false",
      OWNER_APP_OWNER: "",
      ...env,
    },
  });
  let outputs = {};
  try {
    outputs = Object.fromEntries(readFileSync(out, "utf8").trim().split("\n").map((l) => l.split("=")));
  } catch {}
  return { code: r.status, stdout: r.stdout, stderr: r.stderr, outputs };
}

test("owner_app_owner matching the target's owner mints from the second App (case-insensitive)", () => {
  const r = resolve({ TARGET_REPO: "Some-User/homelab", OWNER_APP_OWNER: "some-user", HAS_OWNER_APP: "true" });
  assert.equal(r.code, 0, r.stdout);
  assert.equal(r.outputs.auth, "app");
  assert.equal(r.outputs.app, "owner");
});

test("a target under any other owner keeps the default App", () => {
  const r = resolve({ TARGET_REPO: "acme-org/web", OWNER_APP_OWNER: "some-user", HAS_OWNER_APP: "true" });
  assert.equal(r.code, 0, r.stdout);
  assert.equal(r.outputs.auth, "app");
  assert.equal(r.outputs.app, "default");
});

test("owner_app_owner set with a secret missing fails, never falls back to the default App", () => {
  for (const target of ["some-user/homelab", "acme-org/web"]) {
    const r = resolve({ TARGET_REPO: target, OWNER_APP_OWNER: "some-user", HAS_OWNER_APP: "false" });
    assert.notEqual(r.code, 0, target);
    assert.match(r.stdout, /owner_app_id \/ owner_app_private_key secrets are not both set/, target);
    assert.equal(r.outputs.auth, undefined, target);
  }
});

test("a second App works with no default App: its owner gets auth=app, others keep host/self auth", () => {
  const mine = resolve({ TARGET_REPO: "some-user/homelab", OWNER_APP_OWNER: "some-user", HAS_OWNER_APP: "true", HAS_APP: "false" });
  assert.equal(mine.outputs.auth, "app");
  assert.equal(mine.outputs.app, "owner");
  const other = resolve({ TARGET_REPO: "acme-org/web", OWNER_APP_OWNER: "some-user", HAS_OWNER_APP: "true", HAS_APP: "false" });
  assert.equal(other.outputs.auth, "host");
});

test("owner_app_owner must be a login", () => {
  const r = resolve({ TARGET_REPO: "some-user/homelab", OWNER_APP_OWNER: "some user;x", HAS_OWNER_APP: "true" });
  assert.notEqual(r.code, 0);
  assert.match(r.stdout, /owner_app_owner must be a login/);
});

test("unset owner_app_owner: exactly today's behaviour", () => {
  const r = resolve({ TARGET_REPO: "some-user/homelab" });
  assert.equal(r.outputs.auth, "app");
  assert.equal(r.outputs.app, "default");
});

test("every step that mints an App token picks the secrets by the target step's app output", () => {
  const id = "${{ steps.target.outputs.app == 'owner' && secrets.owner_app_id || secrets.app_id }}";
  const key = "${{ steps.target.outputs.app == 'owner' && secrets.owner_app_private_key || secrets.app_private_key }}";
  const mints = steps.filter((s) => s.includes("uses: actions/create-github-app-token@"));
  assert.equal(mints.length, 3); // the job's, the reviewer's read-only one, the late one for a fix round's stop
  for (const s of mints) {
    assert.ok(s.includes(`app-id: ${id}\n`), s);
    assert.ok(s.includes(`private-key: ${key}\n`), s);
  }
  // Only HAS_OWNER_APP (a boolean) and those steps read the second App's secrets.
  assert.equal(wf.split("\n").filter((l) => l.includes("secrets.owner_app")).length, 1 + 2 * mints.length);
  assert.match(wf, /HAS_OWNER_APP: \$\{\{ secrets\.owner_app_id != '' && secrets\.owner_app_private_key != '' \}\}/);
});

test("both job templates pass the second App on", () => {
  for (const f of ["agent.yml", "review.yml"]) {
    const t = readFileSync(new URL(`../template/control-repo/.github/workflows/${f}`, import.meta.url), "utf8");
    for (const l of ["owner_app_owner: ${{ vars.AIQ_OWNER_APP_OWNER }}", "owner_app_id: ${{ secrets.AIQ_OWNER_APP_ID }}", "owner_app_private_key: ${{ secrets.AIQ_OWNER_APP_PRIVATE_KEY }}"]) assert.ok(t.includes(l), `${f}: ${l}`);
  }
});
