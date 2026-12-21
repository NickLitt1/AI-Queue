#!/usr/bin/env node
// The GitHub half of the runner governor (#46). bin/governor.mjs runs on the runner host with no
// gh login and records what it wants in its state file; this applies it. The control repo's `watch`
// job runs it on its aiq-control runner (same host as the governor) with board_token as GH_TOKEN:
//
//   governor-apply.mjs --control owner/ops [--owner <boards owner>] [--state FILE] [--max-age 30] [--dry-run]
//
// - aiq-paused on each runner the governor keeps stopped for pace, off on the others (an API call
//   only when the label has to change);
// - the board header (each board's short description), with "fleet" AIs' runners counted from
//   GitHub.
// Only that label, only runners of --control, only boards of --owner (lib/governor.mjs applyPlan):
// the state file is writable by the host user. No state file (no governor on this host) or a stale
// one changes nothing. Failures are warnings; the exit code stays 0 so a watch run isn't failed by
// them. GH_TOKEN empty or unset: the host's gh login, as before. AIQ_GH overrides the gh command.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PAUSED_LABEL, STATE_MAX_AGE_MIN, applyPlan, fleetCounts, wantedHeader } from "../lib/governor.mjs";
import { ghFailure, runGh } from "../lib/gh-run.mjs";

const arg = (n, d) => { const i = process.argv.indexOf(n); return i >= 0 ? process.argv[i + 1] : d; };
const expand = (p) => (p?.startsWith("~/") ? path.join(os.homedir(), p.slice(2)) : p);
const control = arg("--control", process.env.GITHUB_REPOSITORY || "");
const owner = arg("--owner", "");
const stateFile = expand(arg("--state", "") || "~/.local/state/ai-queue/governor.json");
const maxAgeMin = Number(arg("--max-age", "") || STATE_MAX_AGE_MIN);
const dryRun = process.argv.includes("--dry-run");
const ghCmd = (process.env.AIQ_GH || "gh").split(" ").filter(Boolean);
const log = (m) => console.log(`governor-apply: ${m}`);
const warn = (m) => console.log(`::warning::governor-apply: ${m}`);

function gh(args) {
  const r = runGh(ghCmd, args, { timeout: 30_000 });
  if (r.status !== 0) throw new Error(ghFailure(r, `gh ${args.slice(0, 2).join(" ")}`));
  return r.stdout;
}

if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(control)) {
  warn(`--control owner/name is required (got '${control}')`);
  process.exit(0);
}
let state;
try {
  state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
} catch (e) {
  if (e.code === "ENOENT") log(`no governor state at ${stateFile} (no governor on this host); nothing to apply`);
  else warn(`${stateFile}: ${e.message}`);
  process.exit(0);
}
const p = applyPlan(state, { control, owner, maxAgeMin });
if (p.error) {
  warn(`${p.error}; nothing applied`);
  process.exit(0);
}
for (const s of p.skipped) warn(`skipped ${s}`);

for (const l of p.labels) {
  try {
    const has = JSON.parse(gh(["api", `repos/${l.repo}/actions/runners/${l.id}`])).labels.some((x) => x.name === PAUSED_LABEL);
    if (has === l.paused) continue;
    log(`${dryRun ? "would " : ""}${l.paused ? "add" : "remove"} ${PAUSED_LABEL} on ${l.unit}`);
    if (dryRun) continue;
    if (l.paused) gh(["api", "-X", "POST", `repos/${l.repo}/actions/runners/${l.id}/labels`, "-f", `labels[]=${PAUSED_LABEL}`, "--silent"]);
    else gh(["api", "-X", "DELETE", `repos/${l.repo}/actions/runners/${l.id}/labels/${PAUSED_LABEL}`, "--silent"]);
  } catch (e) {
    warn(`${l.unit}: ${PAUSED_LABEL} label: ${e.message}`);
  }
}

const fleet = {};
for (const [ai, f] of Object.entries(p.fleet)) {
  try {
    const out = gh(["api", "--paginate", `repos/${f.repo}/actions/runners`, "-q", ".runners[]"]);
    fleet[ai] = fleetCounts(out.split("\n").filter(Boolean).map((x) => JSON.parse(x)), f.label);
  } catch (e) {
    warn(`${ai}: fleet count from ${f.repo} failed (${e.message}); header uses the governor host's runners`);
  }
}

if (!p.boards.length) process.exit(0);
const text = wantedHeader(state, fleet);
log(`header: ${text}`);
for (const b of p.boards) {
  if (dryRun) continue;
  try {
    gh(["project", "edit", String(b.number), "--owner", b.owner, "--description", text]);
  } catch (e) {
    warn(`board ${b.owner} #${b.number}: header not written: ${e.message}`);
  }
}
