#!/usr/bin/env node
// Do commits about to be bundled look like they hold a secret? A bundle is raw git data that can't be
// redacted, so keep-unpushed.sh asks this before the bundle goes into the Actions artifact.
//
//   scan-commits.mjs <repo-dir> <rev-list arguments>
//
// Looks at every new commit, tree and file for the shapes redact() masks, and at the paths for .env
// files. A backstop like redact() itself: a secret of another shape, or inside a compressed file,
// passes. Exit 0 = nothing found, 1 = something found, 2 = the scan failed.
import { spawnSync } from "node:child_process";
import { hasSecret } from "../lib/stream-format.mjs";

const [dir, ...revs] = process.argv.slice(2);
function git(args, input) {
  const r = spawnSync("git", ["-C", dir, ...args], { input, maxBuffer: 256 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`git ${args[0]} failed: ${r.error?.message ?? String(r.stderr).trim()}`);
  return r.stdout;
}
const ENV_FILE = /(^|\/)\.env(\.(?!(example|sample|template)$)[^/]*)?$/;

try {
  // -m: a file added by a merge commit counts too. Deleting a .env is not adding one.
  const paths = git(["log", "-m", "--no-renames", "--diff-filter=d", "--name-only", "--format=", "-z", ...revs])
    .toString("utf8").split("\0").map((p) => p.replace(/^\n+/, ""));
  let found = paths.some((p) => ENV_FILE.test(p));
  const ids = git(["rev-list", "--objects", "--no-object-names", ...revs]);
  const all = git(["cat-file", "--batch"], ids);
  // Each object: "<id> <type> <size>\n<content>\n".
  for (let at = 0; !found && at < all.length;) {
    const eol = all.indexOf(10, at);
    const size = Number(all.toString("latin1", at, eol).split(" ")[2]);
    if (eol < 0 || !Number.isInteger(size)) throw new Error("unexpected cat-file output");
    found = hasSecret(all.toString("latin1", eol + 1, eol + 1 + size));
    at = eol + size + 2;
  }
  process.exitCode = found ? 1 : 0;
} catch (e) {
  console.log(`scan-commits: ${e.message}`);
  process.exitCode = 2;
}
