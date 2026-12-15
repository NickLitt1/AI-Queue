#!/usr/bin/env node
/**
 * Runner governor (one tick; runner/install-governor.sh runs it from a systemd timer). Pace decides
 * how many of this host's agent runners listen; the board header shows the pace and when a slot
 * opens. See lib/governor.mjs for the pace command's output contract.
 *
 *   governor.mjs [--config ~/.config/ai-queue/governor.json] [--dry-run]
 *
 * Config:
 *   {
 *     "pace": ["node", "/path/to/pace-cap.mjs"],   // argv; prints the pace JSON
 *     "paceCwd": "/path",                           // optional
 *     "groups": { "claude": ["aiq-runner-host-agent-1", ...] },   // systemd user units per AI
 *     "boards": [{ "owner": "org", "number": 3 }],  // headers to write (optional)
 *     "timezone": "America/New_York",
 *     "state": "~/.local/state/ai-queue/governor.json",           // optional
 *     "manageRunners": false,  // optional, default false: see below
 *     "fleet": { "claude": { "repo": "owner/control", "label": "claude-agent" } }  // optional
 *   }
 *
 * "fleet": count an AI's runners for the header from GitHub (every host's runners with that label
 * on that repo) instead of this host's units, so a header written from one host covers them all.
 *
 * By default the governor only reports: runners stay listening all the time (an idle runner costs
 * no AI usage; a job only runs when something dispatches one), pace is enforced where work is
 * dispatched, and a job that started under pace finishes even if it goes over. With
 * "manageRunners": true it also stops idle runners over the pace cap (labelled aiq-paused) and
 * starts them again, for hosts where dispatches don't check pace themselves.
 * A pace command that fails or prints nothing usable changes no runner (fail safe: no start, no
 * stop) and the header says pace is unknown.
 */
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PAUSED_LABEL, fleetCounts, headerText, pausedUnits, plan } from "../lib/governor.mjs";

const arg = (n, d) => { const i = process.argv.indexOf(n); return i >= 0 ? process.argv[i + 1] : d; };
const home = os.homedir();
const expand = (p) => (p?.startsWith("~/") ? path.join(home, p.slice(2)) : p);
const configFile = expand(arg("--config", "~/.config/ai-queue/governor.json"));
const dryRun = process.argv.includes("--dry-run");
const cfg = JSON.parse(fs.readFileSync(configFile, "utf8"));
const tz = cfg.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone;
const now = new Date();
const log = (m) => console.log(`governor: ${m}`);

function readPace() {
  if (!Array.isArray(cfg.pace) || !cfg.pace.length) return { error: "no pace command configured" };
  const r = spawnSync(cfg.pace[0], cfg.pace.slice(1), { cwd: expand(cfg.paceCwd) || undefined, encoding: "utf8", timeout: 60_000 });
  if (r.status !== 0) return { error: `pace command exit ${r.status}: ${String(r.stderr).trim().split("\n").pop()}` };
  try {
    const doc = JSON.parse(r.stdout);
    if (!doc?.ais || typeof doc.ais !== "object") throw new Error("no ais");
    return { doc };
  } catch (e) {
    return { error: `pace command printed no pace JSON (${e.message})` };
  }
}

const sysctl = (...a) => spawnSync("systemctl", ["--user", ...a], { encoding: "utf8" });
function unitState(name) {
  const active = sysctl("is-active", `${name}.service`).stdout.trim() === "active";
  let busy = false;
  if (active) {
    const cg = sysctl("show", "-p", "ControlGroup", "--value", `${name}.service`).stdout.trim();
    try {
      const pids = fs.readFileSync(path.join("/sys/fs/cgroup", cg, "cgroup.procs"), "utf8").split("\n").filter(Boolean);
      busy = pids.some((p) => {
        try { return fs.readFileSync(`/proc/${p}/cmdline`, "utf8").includes("Runner.Worker"); } catch { return false; }
      });
    } catch {
      busy = true; // can't tell: treat as busy, so it is never stopped mid-job
    }
  }
  return { name, active, busy };
}

/** The runner's repo and id, from the .runner file in the unit's working directory. */
function runnerIdentity(name) {
  const dir = sysctl("show", "-p", "WorkingDirectory", "--value", `${name}.service`).stdout.trim();
  try {
    const r = JSON.parse(fs.readFileSync(path.join(dir, ".runner"), "utf8").replace(/^\uFEFF/, ""));
    const m = String(r.gitHubUrl ?? "").match(/github\.com\/([^/]+\/[^/]+?)\/?$/);
    return m && Number.isInteger(r.agentId) ? { repo: m[1], id: r.agentId } : null;
  } catch {
    return null;
  }
}

/**
 * PAUSED_LABEL on the runner while the governor keeps it stopped for pace, off otherwise, so
 * monitoring can tell a pace stop from a runner that's down (a stopped runner without the label
 * should page). Only calls the API when the label has to change.
 */
function syncPausedLabel(unit, paused, ai) {
  const who = runnerIdentity(unit);
  if (!who) return log(`${ai}: ${unit}: no .runner identity; ${PAUSED_LABEL} label not managed`);
  const gh = (args) => execFileSync("gh", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 30_000 });
  try {
    const has = JSON.parse(gh(["api", `repos/${who.repo}/actions/runners/${who.id}`])).labels.some((l) => l.name === PAUSED_LABEL);
    if (has === paused) return;
    actions.push(`${ai}: ${paused ? "add" : "remove"} ${PAUSED_LABEL} on ${unit}`);
    if (dryRun) return;
    if (paused) gh(["api", "-X", "POST", `repos/${who.repo}/actions/runners/${who.id}/labels`, "-f", `labels[]=${PAUSED_LABEL}`, "--silent"]);
    else gh(["api", "-X", "DELETE", `repos/${who.repo}/actions/runners/${who.id}/labels/${PAUSED_LABEL}`, "--silent"]);
  } catch (e) {
    log(`${ai}: ${unit}: ${PAUSED_LABEL} label: ${String(e.stderr ?? e.message).trim().split("\n").pop()}`);
  }
}

const pace = readPace();
if (pace.error) log(pace.error);
const runners = {};
const actions = [];
for (const [ai, units] of Object.entries(cfg.groups ?? {})) {
  const states = units.map(unitState);
  const p = pace.doc?.ais?.[ai];
  if (cfg.manageRunners === true && p && Number.isFinite(p.cap)) {
    const { start, stop, want } = plan(states, p.cap);
    for (const u of stop) {
      // Re-check right before stopping: a job may have been assigned since the first look.
      if (unitState(u).busy) continue;
      actions.push(`${ai}: stop ${u}`);
      if (!dryRun) sysctl("stop", `${u}.service`);
    }
    for (const u of start) {
      actions.push(`${ai}: start ${u}`);
      if (!dryRun) sysctl("start", `${u}.service`);
    }
    log(`${ai}: tier ${p.tier ?? "?"} cap ${p.cap} -> want ${want} of ${units.length}`);
  } else if (cfg.manageRunners === true) {
    log(`${ai}: no pace for it; runners left as they are`);
  }
  const after = dryRun ? states : units.map(unitState);
  if (cfg.manageRunners === true && p && Number.isFinite(p.cap)) {
    const want = Math.max(0, Math.min(Math.floor(p.cap), units.length));
    const paused = new Set(pausedUnits(after, want));
    for (const u of units) syncPausedLabel(u, paused.has(u), ai);
  } else {
    // Not managing: no runner is paused by us, so clear a label left by an earlier mode.
    for (const u of units) syncPausedLabel(u, false, ai);
  }
  runners[ai] = { installed: units.length, listening: after.filter((u) => u.active).length, busy: after.filter((u) => u.busy).length };
}
for (const a of actions) log(`${dryRun ? "would " : ""}${a}`);

for (const [ai, f] of Object.entries(cfg.fleet ?? {})) {
  try {
    const r = spawnSync("gh", ["api", "--paginate", `repos/${f.repo}/actions/runners`, "-q", ".runners[]"], { encoding: "utf8", timeout: 30_000 });
    if (r.status !== 0) throw new Error((r.stderr || "").trim().split("\n").pop());
    const list = r.stdout.split("\n").filter(Boolean).map((l) => JSON.parse(l));
    runners[ai] = fleetCounts(list, f.label || "claude-agent");
  } catch (e) {
    log(`${ai}: fleet count from ${f.repo} failed (${e.message}); header uses this host's runners`);
  }
}

const text = headerText(pace.doc ?? { ais: {} }, runners, { tz, now });
log(`header: ${text}`);
for (const b of cfg.boards ?? []) {
  if (dryRun) continue;
  try {
    execFileSync("gh", ["project", "edit", String(b.number), "--owner", b.owner, "--description", text], { stdio: ["ignore", "ignore", "pipe"], timeout: 30_000 });
  } catch (e) {
    log(`board ${b.owner} #${b.number}: header not written: ${String(e.stderr ?? e.message).trim().split("\n").pop()}`);
  }
}

const stateFile = expand(cfg.state || "~/.local/state/ai-queue/governor.json");
if (!dryRun) {
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });
  fs.writeFileSync(`${stateFile}.tmp`, JSON.stringify({ updatedAt: now.toISOString(), timezone: tz, pace: pace.doc ?? null, paceError: pace.error ?? null, runners, actions, header: text }, null, 1) + "\n");
  fs.renameSync(`${stateFile}.tmp`, stateFile);
}
