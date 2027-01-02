// check-gh.sh: a job whose `gh` can't work stops before the agent starts.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aiq-check-gh-"));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

let n = 0;
/** Runs the check with these `gh`s on PATH, first one first. */
function check(...ghs) {
  const t = path.join(tmp, String(n++));
  const dirs = ghs.map((_, i) => path.join(t, String(i)));
  ghs.forEach((text, i) => {
    fs.mkdirSync(dirs[i], { recursive: true });
    fs.writeFileSync(path.join(dirs[i], "gh"), text, { mode: 0o755 });
  });
  const out = path.join(t, "out");
  const env = { ...process.env, PATH: `${dirs.join(":")}:${process.env.PATH}`, GITHUB_OUTPUT: out, AIQ_GH_RETRY_SECONDS: "0", GH_TOKEN: "ghs_x" };
  delete env.AIQ_GH_WRAPPED;
  const r = spawnSync("bash", [path.join(root, "bin/check-gh.sh"), "acme/web"], { env, encoding: "utf8" });
  return { ...r, output: fs.existsSync(out) ? fs.readFileSync(out, "utf8") : "" };
}

test("check-gh: passes when gh can read the job's repo", () => {
  const r = check('#!/bin/sh\n[ "$*" = "api repos/acme/web --silent" ] && [ "$GH_TOKEN" = ghs_x ]\n');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(r.output, "");
});

test("check-gh: a passing hiccup is tried again", () => {
  const flag = path.join(tmp, "flag");
  const r = check(`#!/bin/sh\n[ -e '${flag}' ] || { touch '${flag}'; exit 1; }\n`);
  assert.equal(r.status, 0, r.stdout + r.stderr);
});

test("check-gh: another gh wrapper that runs ours again stops the job and says why", () => {
  // A host's wrapper that runs the first other gh on PATH (ours) and gives up when it comes back.
  const host = `#!/bin/bash
[[ -z "$HOST_DEPTH" ]] || { echo "host wrapper: refusing to recurse" >&2; exit 3; }
export HOST_DEPTH=1
for d in \${PATH//:/ }; do [[ -x $d/gh && $d/gh != "$0" ]] && exec "$d/gh" "$@"; done
`;
  const r = check(fs.readFileSync(path.join(root, "runner/gh-wrapper.sh"), "utf8"), host, "#!/bin/sh\nexit 0\n");
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /refusing to recurse/);
  assert.match(r.output, /^error=gh doesn't work on this runner .*agent was not started/);
});

test("agent-job.yml: gh is checked after the wrapper is installed and before the agent, and Result shows why", () => {
  const yml = fs.readFileSync(path.join(root, ".github/workflows/agent-job.yml"), "utf8");
  const at = ['broker-token.mjs" --install', "bin/check-gh.sh", "bin/run-agent.sh"].map((s) => yml.indexOf(s));
  assert.ok(at[0] > 0 && at[0] < at[1] && at[1] < at[2], String(at));
  assert.match(yml, /SETUP_ERROR: >-\n.*steps\.gh_check\.outputs\.error/);
});
