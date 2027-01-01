#!/usr/bin/env node
// Chooses the agent for `agent: auto` and writes it to $GITHUB_OUTPUT. Always exits 0: when the
// runner list can't be read, or nothing is eligible, the job runs on Claude and the summary says
// why. A fix round (a PR with a trusted origin marker) stays with the agent that opened it.
//
// The pick is recorded in a reservations file on this host, keyed by run id, and counted until
// that run's agent job exists. Choosing holds a lock on the file so two control runners on this
// host can't pick at the same time; the workflow also serializes the job across hosts and keeps
// waiting chooses (up to 100) instead of cancelling them. A pick made on another host is read
// back from that choose job's log.
//
//   AIQ_AUTO_AGENTS       comma list, preference order
//   AIQ_REPO_MAX_ACTIVE   optional per-repo cap (queued or running) per agent, agent.yml and review.yml
//   AIQ_RUNNER_LABELS     JSON labels for Claude (default ["claude-agent"]). A JSON string is one label.
//   AIQ_GROK_RUNNER_LABELS
//   AIQ_BOT_LOGIN         logins whose origin markers count, besides the token's own
//   AIQ_CHOOSE_REPO       target repo (owner/name). Not TARGET_REPO: the hardened gh wrapper
//                         would mint a token for that repo.
//   PR                    set on a dispatch that names a PR: stay with the agent that opened it.
//                         Reading that PR needs the token to have pull-request access on the target.
//   AIQ_GOVERNOR_STATE    governor state file (default ~/.local/state/ai-queue/governor.json)
//   AIQ_RESERVATIONS      reservations file (default: reservations.json next to the governor state)
//   GH_TOKEN              AIQ_BOARD_TOKEN. Empty: dropped, and so is GITHUB_TOKEN, so gh uses
//                         the host login. The workflow token cannot list runners. A hardened host
//                         has no gh login; without AIQ_BOARD_TOKEN the choice falls back to Claude.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { DEFAULT_AGENT } from "../lib/agents.mjs";
import {
  agentList, budgetFromPace, choiceFromLog, chooseAgent, countAgentJobs, originAuthor, parseJsonValues,
  reconcileReservations, repoFromTitle, runClaimsAgent, runnerLabelsFor, runnerLabelsOutput, runnersByAgent,
} from "../lib/choose-agent.mjs";
import { ghFailure, ghEnv, runGh } from "../lib/gh-run.mjs";
import { STATE_MAX_AGE_MIN } from "../lib/governor.mjs";

const labelOpts = () => ({ claude: process.env.AIQ_RUNNER_LABELS, grok: process.env.AIQ_GROK_RUNNER_LABELS });
const one = (s) => String(s ?? "").replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").replace(/\b(?:gh[pousr]_[A-Za-z0-9_]{10,}|github_pat_[A-Za-z0-9_]{10,})\b/g, "[redacted]").trim();

function warn(message) {
  const text = one(message).slice(0, 300);
  if (text) console.log(`::warning title=choose-agent::${text}`);
}

function emit(decision, model = "") {
  const name = agentList([decision.agent])[0] || DEFAULT_AGENT;
  const labels = runnerLabelsOutput(name, labelOpts());
  const line = one(decision.why) || `${name}: the choice could not be made`;
  const body = `agent=${name}\nmodel=${one(model)}\nrunner_labels=${labels}\nwhy=${line}\n`;
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, body);
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${line}\n`);
  if (decision.warning) warn(decision.warning);
  console.log(`choose-agent: ${line}`);
}

function gh(args) {
  // ghEnv drops an empty GH_TOKEN. Actions also sets GITHUB_TOKEN, which gh prefers to the host
  // login and which cannot list runners, so drop that too when no board token was passed.
  const base = ghEnv();
  const env = base === process.env ? { ...process.env } : { ...base };
  if (!env.GH_TOKEN) delete env.GITHUB_TOKEN;
  const r = runGh(["gh"], args, { timeout: 30_000, env });
  if (r.status !== 0) throw new Error(ghFailure(r, `gh ${args.slice(0, 2).join(" ")}`));
  return r.stdout;
}

/**
 * A job log. gh refuses to print one that contains terminal escapes unless passed
 * `--allow-escape-sequences`, and Actions logs often contain them. An older gh has no such flag
 * and exits with `unknown flag`, so try again without it. Any other failure is the caller's.
 */
function jobLog(control, jobId) {
  const endpoint = `repos/${control}/actions/jobs/${jobId}/logs`;
  try {
    return gh(["api", "--allow-escape-sequences", endpoint]);
  } catch (e) {
    if (/unknown flag: --allow-escape-sequences/i.test(String(e?.message ?? ""))) return gh(["api", endpoint]);
    throw e;
  }
}

const SLUG = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const STATUSES = ["queued", "in_progress", "waiting", "pending", "requested"];
const WORKFLOWS = ["agent.yml", "review.yml"];
const MAX_RUNS = 100;

function reservationsFile() {
  if (process.env.AIQ_RESERVATIONS) return process.env.AIQ_RESERVATIONS;
  const state = process.env.AIQ_GOVERNOR_STATE || path.join(os.homedir(), ".local/state/ai-queue/governor.json");
  return path.join(path.dirname(state), "reservations.json");
}

function loadReservations(file) {
  try {
    const v = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!v || typeof v !== "object" || Array.isArray(v)) return {};
    return v;
  } catch (e) {
    if (e.code !== "ENOENT") warn(`reservations not read (${one(e.message)}); starting from what the queue shows`);
    return {};
  }
}

function writeReservations(file, data) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.tmp`);
    fs.writeFileSync(tmp, JSON.stringify(data));
    fs.renameSync(tmp, file);
  } catch (e) {
    warn(`couldn't record the pick (${one(e.message).slice(0, 160)}), so the next dispatch may not see it`);
  }
}

/** Add this run's pick. An empty run id (a local dry run) records nothing. */
function remember(saved, runId, agent, repo) {
  const next = { ...saved };
  const name = agentList([agent])[0];
  if (runId && name) next[String(runId)] = { agent: name, repo: repo || "", at: new Date().toISOString() };
  return next;
}

/** The agent that opened this PR, or null when there is nothing to stay with. Warns and returns null on trouble. */
function authorOf(repo, pr) {
  let login = "";
  try {
    login = gh(["api", "user", "-q", ".login"]).trim();
  } catch {
    /* AIQ_BOT_LOGIN still counts when the token's own login can't be read */
  }
  const trust = [login, ...(process.env.AIQ_BOT_LOGIN || "").split(",")].map((s) => s.trim()).filter(Boolean);
  const raw = gh(["api", "--paginate", `repos/${repo}/issues/${pr}/comments?per_page=100`, "-q", ".[] | {login: .user.login, body}"]);
  const comments = parseJsonValues(raw).filter((c) => c && typeof c === "object").map((c) => ({ user: { login: c.login }, body: c.body }));
  const found = originAuthor(comments, trust);
  if (found?.agent) return found;
  if (found?.untrusted) warn(`PR #${pr} has an origin marker from a login this job doesn't trust, so the agent was chosen again`);
  if (found?.unknown) warn(`PR #${pr}'s origin marker doesn't say which agent, so one was chosen`);
  return null;
}

function readBudget(file) {
  let state;
  try {
    state = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    if (e.code !== "ENOENT") warn(`governor state not read (${one(e.message)}); budget unknown`);
    return {};
  }
  const at = new Date(state.updatedAt);
  if (!Number.isFinite(at.getTime()) || (Date.now() - at) / 60_000 > STATE_MAX_AGE_MIN) {
    console.log("choose-agent: governor state is stale; budget unknown");
    return {};
  }
  return budgetFromPace(state.pace);
}

/** A pick recorded on another host: the choose job finished, and its log names the agent. */
function fillFromLogs(control, runs, labelsByAgent, saved) {
  let missed = 0;
  for (const run of runs) {
    const id = String(run.id);
    if (saved[id] || runClaimsAgent(run, labelsByAgent)) continue;
    const job = (run.jobs ?? []).find((j) => String(j?.name ?? "") === "Choose agent [agent=auto]"
      && String(j?.conclusion ?? "").toLowerCase() === "success" && j.id != null);
    if (!job) continue;
    try {
      const agent = choiceFromLog(jobLog(control, job.id));
      if (agent) saved[id] = { agent, repo: repoFromTitle(run.title), at: new Date().toISOString() };
    } catch (e) {
      missed++;
      if (missed === 1) console.log(`choose-agent: a pick's log wasn't read (${one(e.message).slice(0, 160)})`);
    }
  }
  return missed;
}

function main() {
  const control = process.env.GITHUB_REPOSITORY || "";
  const repo = process.env.AIQ_CHOOSE_REPO || "";
  const pr = /^\d+$/.test(process.env.PR || "") ? process.env.PR : "";
  const runId = process.env.GITHUB_RUN_ID || "";
  const file = reservationsFile();
  const saved = loadReservations(file);
  const target = SLUG.test(repo) ? repo : "";

  if (pr && target) {
    try {
      const found = authorOf(target, pr);
      if (found?.agent) {
        const decision = chooseAgent({ stay: found.agent });
        writeReservations(file, remember(saved, runId, decision.agent, target));
        emit(decision, found.model);
        return;
      }
    } catch (e) {
      warn(`couldn't read PR #${pr} (${one(e.message).slice(0, 180)}), so its author's agent wasn't kept`);
    }
  }

  const giveUp = (error) => {
    const decision = chooseAgent({ error });
    writeReservations(file, remember(saved, runId, decision.agent, target));
    emit(decision);
  };
  if (!SLUG.test(control)) {
    giveUp("the runner list couldn't be read (no control repo)");
    return;
  }
  const agents = agentList(process.env.AIQ_AUTO_AGENTS || "");
  const labelsByAgent = Object.fromEntries(agents.map((a) => [a, runnerLabelsFor(a, labelOpts())]));
  let repoMax = null;
  const maxRaw = (process.env.AIQ_REPO_MAX_ACTIVE || "").trim();
  if (maxRaw) {
    const n = Number(maxRaw);
    if (Number.isInteger(n) && n > 0) repoMax = n;
    else warn(`AIQ_REPO_MAX_ACTIVE=${one(maxRaw)} is not a positive integer; no per-repo limit`);
  }

  let rows;
  try {
    rows = parseJsonValues(gh(["api", "--paginate", `repos/${control}/actions/runners?per_page=100`, "-q", ".runners[] | {status, busy, labels}"]));
  } catch (e) {
    giveUp(`the runner list couldn't be read (${one(e.message).slice(0, 180)})`);
    return;
  }

  const runs = [];
  const missed = [];
  for (const workflow of WORKFLOWS) {
    const batch = [];
    for (const status of STATUSES) {
      try {
        const raw = gh(["api", "--paginate", `repos/${control}/actions/workflows/${workflow}/runs?status=${status}&per_page=100`, "-q", ".workflow_runs[] | {id, title: .display_title}"]);
        for (const row of parseJsonValues(raw)) {
          if (row && row.id != null && String(row.id) !== String(runId)) batch.push({ id: row.id, title: row.title ?? "", jobs: [] });
        }
      } catch (e) {
        const msg = one(e.message);
        // No review.yml on this control repo is an empty queue, not a partial read.
        if (workflow !== "agent.yml" && /404|not found/i.test(msg)) break;
        missed.push(`${workflow} ${status}`);
        console.log(`choose-agent: queue status ${status} for ${workflow} not read (${msg.slice(0, 160)})`);
      }
    }
    if (batch.length > MAX_RUNS) missed.push(`${workflow} truncated`);
    runs.push(...batch.slice(0, MAX_RUNS));
  }
  let jobMiss = 0;
  for (const run of runs) {
    try {
      const raw = gh(["api", "--paginate", `repos/${control}/actions/runs/${run.id}/jobs?per_page=100`, "-q", ".jobs[] | {status, conclusion, labels, name, id}"]);
      run.jobs = parseJsonValues(raw).filter((j) => j && typeof j === "object");
    } catch (e) {
      jobMiss++;
      if (jobMiss === 1) console.log(`choose-agent: a run's jobs weren't read (${one(e.message).slice(0, 160)})`);
    }
  }
  const logMiss = fillFromLogs(control, runs, labelsByAgent, saved);
  if (missed.length || jobMiss || logMiss) warn("the job queue wasn't read completely, so queued jobs may be undercounted");

  const kept = reconcileReservations(saved, runs, labelsByAgent, { complete: missed.length === 0 && jobMiss === 0 });
  const reservations = Object.entries(kept).map(([id, res]) => ({ runId: id, agent: res.agent, repo: res.repo }));
  const { queued, repoActive } = countAgentJobs(runs, labelsByAgent, target, runId, reservations);
  const stateFile = process.env.AIQ_GOVERNOR_STATE || path.join(os.homedir(), ".local/state/ai-queue/governor.json");
  const decision = chooseAgent({
    agents, runners: runnersByAgent(rows, labelsByAgent), queued, repoActive, repoMax, budget: readBudget(stateFile),
  });
  writeReservations(file, remember(kept, runId, decision.agent, target));
  emit(decision);
}

function run() {
  try {
    main();
  } catch (e) {
    emit(chooseAgent({ error: `the choice could not be made (${one(e.message).slice(0, 180)})` }));
  }
}

// One choose at a time on this host. The lock is released when this process exits, including a
// kill, so a dead choose doesn't wedge the next one. Across hosts the workflow's concurrency
// group does the same, and the other host reads the pick back from the log.
function underLock(fn) {
  if (process.env.AIQ_CHOOSE_LOCKED === "1") return fn();
  const file = reservationsFile();
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
  } catch {
    /* fn records what it can, and warns if it can't */
  }
  const r = spawnSync("flock", ["-x", "-w", "120", `${file}.lock`, process.execPath, process.argv[1]], {
    env: { ...process.env, AIQ_CHOOSE_LOCKED: "1" },
    stdio: "inherit",
  });
  if (r.error || r.status !== 0) {
    warn(`couldn't lock reservations (${one(r.error?.message || `flock exit ${r.status}`)}); choosing without the lock`);
    return fn();
  }
}

underLock(run);
