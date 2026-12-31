#!/usr/bin/env node
// Chooses the agent for `agent: auto` and writes it to $GITHUB_OUTPUT. Always exits 0: when the
// runner list can't be read, or nothing is eligible, the job runs on Claude and the summary says
// why. A fix round (a PR with a trusted origin marker) stays with the agent that opened it.
//
//   AIQ_AUTO_AGENTS       comma list, preference order
//   AIQ_REPO_MAX_ACTIVE   optional per-repo cap (queued or running) per agent
//   AIQ_RUNNER_LABELS     JSON labels for Claude (default ["claude-agent"])
//   AIQ_GROK_RUNNER_LABELS
//   AIQ_BOT_LOGIN         logins whose origin markers count, besides the token's own
//   AIQ_CHOOSE_REPO       target repo (owner/name). Not TARGET_REPO: the hardened gh wrapper
//                         would mint a token for that repo.
//   PR                    set on a dispatch that names a PR: stay with the agent that opened it
//   AIQ_GOVERNOR_STATE    governor state file (default ~/.local/state/ai-queue/governor.json)
//   GH_TOKEN              AIQ_BOARD_TOKEN. Empty: dropped, and so is GITHUB_TOKEN, so gh uses
//                         the host login. The workflow token cannot list runners.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DEFAULT_AGENT } from "../lib/agents.mjs";
import {
  agentList, budgetFromPace, chooseAgent, countAgentJobs, originAuthor, parseJsonValues, runnerLabelsFor, runnersByAgent,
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
  const labels = JSON.stringify(runnerLabelsFor(name, labelOpts()));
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

const SLUG = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const STATUSES = ["queued", "in_progress", "waiting", "pending", "requested"];
const MAX_RUNS = 100;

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

function main() {
  const control = process.env.GITHUB_REPOSITORY || "";
  const repo = process.env.AIQ_CHOOSE_REPO || "";
  const pr = /^\d+$/.test(process.env.PR || "") ? process.env.PR : "";

  if (pr && SLUG.test(repo)) {
    try {
      const found = authorOf(repo, pr);
      if (found?.agent) {
        emit(chooseAgent({ stay: found.agent }), found.model);
        return;
      }
    } catch (e) {
      warn(`couldn't read PR #${pr} (${one(e.message).slice(0, 180)}), so its author's agent wasn't kept`);
    }
  }

  if (!SLUG.test(control)) {
    emit(chooseAgent({ error: "the runner list couldn't be read (no control repo)" }));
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
    emit(chooseAgent({ error: `the runner list couldn't be read (${one(e.message).slice(0, 180)})` }));
    return;
  }

  const runs = [];
  const missed = [];
  for (const status of STATUSES) {
    try {
      const raw = gh(["api", "--paginate", `repos/${control}/actions/workflows/agent.yml/runs?status=${status}&per_page=100`, "-q", ".workflow_runs[] | {id, title: .display_title}"]);
      for (const row of parseJsonValues(raw)) {
        if (row && row.id != null && String(row.id) !== String(process.env.GITHUB_RUN_ID || "")) runs.push({ id: row.id, title: row.title ?? "", jobs: [] });
      }
    } catch (e) {
      missed.push(status);
      console.log(`choose-agent: queue status ${status} not read (${one(e.message).slice(0, 160)})`);
    }
  }
  const looked = runs.slice(0, MAX_RUNS);
  let jobMiss = 0;
  for (const run of looked) {
    try {
      const raw = gh(["api", "--paginate", `repos/${control}/actions/runs/${run.id}/jobs?per_page=100`, "-q", ".jobs[] | {status, labels}"]);
      run.jobs = parseJsonValues(raw).filter((j) => j && typeof j === "object");
    } catch (e) {
      jobMiss++;
      if (jobMiss === 1) console.log(`choose-agent: a run's jobs weren't read (${one(e.message).slice(0, 160)})`);
    }
  }
  if (missed.length || jobMiss || runs.length > looked.length) warn("the job queue wasn't read completely, so queued jobs may be undercounted");

  const { queued, repoActive } = countAgentJobs(looked, labelsByAgent, SLUG.test(repo) ? repo : "");
  const stateFile = process.env.AIQ_GOVERNOR_STATE || path.join(os.homedir(), ".local/state/ai-queue/governor.json");
  emit(chooseAgent({
    agents, runners: runnersByAgent(rows, labelsByAgent), queued, repoActive, repoMax, budget: readBudget(stateFile),
  }));
}

try {
  main();
} catch (e) {
  emit(chooseAgent({ error: `the choice could not be made (${one(e.message).slice(0, 180)})` }));
}
