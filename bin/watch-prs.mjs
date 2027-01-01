#!/usr/bin/env node
// CI wake: for every open PR labelled `ai-queue` in the given repos, start an agent fix round when
// CI on its head commit failed or it has merge conflicts. Run on a schedule from the control repo
// (template watch.yml). With --review-repos it also runs the review loop there (lib/pr-review.mjs):
// every open PR from a branch of the repo itself is reviewed once its CI is green, findings start a fix
// round, and the new commit is reviewed again until a round is clear.
//
//   watch-prs.mjs --repos "o/a,o/b" --control owner/ops [--workflow agent.yml] [--max-rounds 3]
//                 [--model sonnet] [--label ai-queue]
//                 [--project-owner O --project-number N [--projects '{"owner/repo":N}'] [--field Agent]] [--dry-run]
//                 [--review-repos "o/a"] [--review-workflow review.yml] [--max-review-rounds 7]
//                 [--review-agent A] [--review-model M] [--trust "my-app[bot]"]
//
// --trust: other logins whose markers count: the App that agents and reviews post as. The label
// `ai-queue-off` stops everything for a PR.
//
// At most one fix round per head commit and --max-rounds per PR; then one "needs a human" comment
// and the board item (if the origin issue is known) goes to Needs human. Markers live in PR comments
// by the watcher's own login (lib/pr-watch.mjs). Uses the host gh login (or GH_TOKEN).
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { decide, fixPrompt, parseMarkers, RESTART } from "../lib/pr-watch.mjs";
import { NAME_RE } from "../lib/agents.mjs";
import { reviewFixJobId, reviewJobId, reviewPrompt } from "../lib/pr-review.mjs";
import { dispatchRetrying } from "../lib/dispatch.mjs";
import { ghEnv } from "../lib/gh-run.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
function arg(name, dflt) {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : dflt;
}
const repos = (arg("--repos", "") || "").split(",").map((s) => s.trim()).filter(Boolean);
const control = arg("--control");
const workflow = arg("--workflow", "agent.yml");
const maxRounds = Number(arg("--max-rounds", "3"));
const defaultModel = arg("--model", "sonnet");
const label = arg("--label", "ai-queue");
const list = (name) => (arg(name, "") || "").split(",").map((s) => s.trim()).filter(Boolean);
const reviewRepos = list("--review-repos");
const reviewWorkflow = arg("--review-workflow", "review.yml");
const maxReviewRounds = Number(arg("--max-review-rounds", "7"));
const reviewAgent = arg("--review-agent", "");
const reviewModel = arg("--review-model", "");
const OFF = "ai-queue-off";
const pOwner = arg("--project-owner", "");
const pNumber = arg("--project-number", "");
const pField = arg("--field", "Agent");
// Per-repo boards: {"owner/repo": N}; a repo not listed uses --project-number.
let projects = {};
try {
  projects = JSON.parse(arg("--projects", "") || "{}");
  if (!projects || typeof projects !== "object" || Array.isArray(projects)) throw new Error("not an object");
} catch (e) {
  console.error(`watch-prs: --projects must be a JSON object of repo -> project number (${e.message})`);
  process.exit(1);
}
const boardFor = (repo) => String(projects[repo] ?? pNumber ?? "");
const dryRun = process.argv.includes("--dry-run");

const SLUG = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
if (!repos.length) {
  console.error("watch-prs: no repos to watch (set AIQ_ALLOWED_REPOS on the control repo)");
  process.exit(1);
}
for (const r of [...repos, ...reviewRepos, control]) if (!r || !SLUG.test(r)) {
  console.error(`watch-prs: bad repo '${r}'`);
  process.exit(1);
}

function gh(args) {
  const r = spawnSync("gh", args, { encoding: "utf8", maxBuffer: 64 << 20, env: ghEnv() });
  if (r.status !== 0) throw new Error(`gh ${args.slice(0, 2).join(" ")}: ${(r.stderr || r.stdout).trim().slice(0, 300)}`);
  return r.stdout;
}

const login = [process.env.AIQ_LOGIN || gh(["api", "user", "-q", ".login"]).trim(), ...list("--trust")];
const rows = [];
let errors = 0;

// Titles of the control repo's unfinished runs; they hold the job ids. Read before any PR: a run that
// has ended by now has its verdict or commit on the PR we read next, so nothing is started twice.
// When they can't be read, every job counts as running.
let active = [];
function activeRuns() {
  // In the order a run goes through them, so one that moves on between two calls isn't missed.
  return ["requested", "waiting", "pending", "queued", "in_progress"].flatMap((s) =>
    gh(["api", `repos/${control}/actions/runs?status=${s}&per_page=100`, "--paginate", "--jq", ".workflow_runs[].display_title"]).split("\n"));
}
if (reviewRepos.length) refresh();
function refresh() {
  try {
    // Adds to the earlier list: a job active then may have ended since, after its PR was read, so its
    // result isn't in what we hold. It gets its turn on the next tick.
    active = [...active, ...activeRuns()];
  } catch (e) {
    active = null;
    errors++;
    console.log(`::warning title=watch-prs::can't read the control repo's runs: ${String(e.message).replace(/\r?\n/g, " ")}`);
  }
}
function isActive(id) {
  const found = () => active === null || active.some((t) => t.includes(`[${id}]`));
  if (found()) return true;
  // Look again before anything is started: a run goes back to queued between its jobs.
  refresh();
  return found();
}
/**
 * Starts a review-loop job. Its marker is already on the PR, so a start that GitHub drops would
 * otherwise wait hours for the next try (WAITS_MS).
 */
const dispatchJob = (id, args) => dispatchRetrying({
  start: () => gh(args),
  // Any status: a run can end between two looks. Newer than this start only (with room for clock
  // differences), because an earlier try at the same commit has the same id.
  exists: (since) => gh(["api", `repos/${control}/actions/runs?event=workflow_dispatch&per_page=100&created=%3E%3D${new Date(since - 60_000).toISOString().slice(0, 19)}Z`,
    "--jq", ".workflow_runs[].display_title"]).includes(`[${id}]`),
  waits: process.env.AIQ_RETRY_WAITS_MS?.split(",").map(Number),
});
/** All comments of a PR: `gh pr list` returns only the first 100, and a marker may be past them. */
const allComments = (repo, n) => gh(["api", `repos/${repo}/issues/${n}/comments?per_page=100`, "--paginate", "--jq",
  ".[] | {login: .user.login, body, createdAt: .created_at, url: .html_url}"])
  .split("\n").filter(Boolean).map((l) => JSON.parse(l)).map(({ login: by, ...c }) => ({ ...c, author: { login: by } }));
// -R: a wrapper that mints a repo-scoped App token does not read the repo out of a PR URL.
const commentOn = (repo, url, body) => gh(["pr", "comment", url, "-R", repo, "--body", body]);

const has = (all, repo) => all.some((r) => r.toLowerCase() === repo.toLowerCase());
for (const repo of [...repos, ...reviewRepos.filter((r) => !has(repos, r))]) {
  const reviewing = has(reviewRepos, repo);
  let prs;
  try {
    prs = JSON.parse(gh([
      "pr", "list", "-R", repo, ...(reviewing ? [] : ["--label", label]), "--state", "open", "--limit", reviewing ? "500" : "100",
      "--json", "number,url,headRefName,baseRefName,headRefOid,mergeable,isDraft,statusCheckRollup,comments,labels,author,isCrossRepository",
    ]));
  } catch (e) {
    console.log(`watch-prs: ${repo}: ${e.message}`);
    errors++;
    continue;
  }
  for (const pr of prs) {
    const labels = (pr.labels ?? []).map((l) => l.name);
    const mine = labels.includes(label) || !reviewing;
    // Reviews run the PR's code on the runner host: never a fork's. Other bots (dependency updates)
    // only when an agent's PR carries the label.
    const review = reviewing && !pr.isCrossRepository && (mine || !pr.author?.is_bot);
    if (!mine && !review) continue;
    if (review && (pr.comments ?? []).length >= 100) {
      try {
        pr.comments = allComments(repo, pr.number);
      } catch (e) {
        console.log(`watch-prs: ${repo}#${pr.number}: ${e.message}`);
        errors++;
        continue;
      }
    }
    const d = labels.includes(OFF) ? { action: "skip", reason: `label ${OFF}` }
      : decide(pr, { login, maxRounds, fixCi: mine && has(repos, repo), review: review ? { maxRounds: maxReviewRounds, isActive } : null });
    rows.push({ repo, pr: pr.number, action: d.action, reason: d.reason });
    console.log(`watch-prs: ${repo}#${pr.number}: ${d.action} (${d.reason})`);
    if (d.action === "skip" || dryRun) continue;

    // The run that opened the PR: its fix rounds use the same agent and model.
    const markers = parseMarkers(pr.comments, login);
    const o = markers.origin ?? {};
    const named = o.model && o.model !== "default" ? o.model : "";
    const origin = {
      issue: /^\d+$/.test(o.issue ?? "") ? o.issue : "",
      agent: NAME_RE.test(o.agent ?? "") ? o.agent : "",
      // --model is a Claude default, so it doesn't apply to an agent the marker names.
      model: named || (o.agent ? "" : defaultModel),
    };

    try {
      // The review loop's marker goes first: a job that then fails to start is tried again, while one
      // started without its marker would be started on every tick.
      if (d.action === "review") {
        commentOn(repo, pr.url,
          `AI-Queue: started review round ${d.round} on \`${pr.headRefOid.slice(0, 8)}\` (label \`${OFF}\` stops this).\n\n<!-- aiq:review sha=${pr.headRefOid} round=${d.round} -->`);
        const id = reviewJobId(pr.number, pr.headRefOid);
        dispatchJob(id, [
          "workflow", "run", reviewWorkflow, "-R", control,
          "-f", `repo=${repo}`, "-f", `pr=${pr.number}`, "-f", `sha=${pr.headRefOid}`, "-f", `round=${d.round}`,
          "-f", `job_id=${id}`, "-f", `agent=${reviewAgent}`, "-f", `model=${reviewModel}`,
          "-f", `prompt=${reviewPrompt({ repo, pr, round: d.round, previous: markers.reviewed })}`,
        ]);
      } else if (d.action === "fix") {
        const prompt = fixPrompt({ repo, pr, kind: d.kind, round: d.round, failed: d.failed, review: d.review });
        const id = reviewFixJobId(pr.number, pr.headRefOid);
        const args = [
          "workflow", "run", workflow, "-R", control,
          "-f", `repo=${repo}`, "-f", `ref=${pr.headRefName}`, "-f", `pr=${pr.number}`, "-f", `issue=${origin.issue}`,
          "-f", `model=${origin.model}`,
          // Only when named: a control repo from before the agent input refuses the dispatch otherwise.
          ...(origin.agent ? ["-f", `agent=${origin.agent}`] : []),
          ...(d.kind === "review" ? ["-f", `job_id=${id}`] : []),
          "-f", `prompt=${prompt}`,
        ];
        const what = d.kind === "ci"
          ? `CI failed on \`${pr.headRefOid.slice(0, 8)}\` (${d.failed.map((f) => f.name).join(", ")})`
          : d.kind === "review" ? `review round ${d.round} has findings` : "the branch has merge conflicts";
        // No marker yet, so when this fails the next tick tries again.
        if (d.kind !== "review") gh(args);
        commentOn(repo, pr.url,
          `AI-Queue: ${what}. Started ${d.kind === "review" ? "a fix round for them" : `fix round ${d.round} of ${maxRounds}`}.\n\n<!-- aiq:fix sha=${pr.headRefOid} round=${d.round} kind=${d.kind} -->`);
        if (d.kind === "review") dispatchJob(id, args);
      } else if (d.action === "give-up") {
        commentOn(repo, pr.url,
          `AI-Queue: ${d.reason}. Leaving this PR for a human; no more automatic rounds. To start over, comment \`${RESTART}\` as a login the watcher trusts.\n\n<!-- aiq:gave-up sha=${pr.headRefOid} -->`);
        const board = boardFor(repo);
        if (pOwner && board && origin.issue) {
          spawnSync("node", [path.join(here, "board.mjs"), "--owner", pOwner, "--project", board,
            "--url", `https://github.com/${repo}/issues/${origin.issue}`, "--field", pField, "--value", "Needs human"], { stdio: "inherit", env: ghEnv() });
        }
      }
    } catch (e) {
      console.log(`::warning title=watch-prs ${repo}#${pr.number}::${String(e.message).replace(/\r?\n/g, " ")}`);
      errors++;
    }
  }
}

if (process.env.GITHUB_STEP_SUMMARY) {
  const esc = (s) => String(s).replace(/\|/g, "\\|");
  let md = `## CI wake${dryRun ? " (dry run)" : ""}\n\n`;
  md += rows.length
    ? "| PR | Action | Why |\n|---|---|---|\n" + rows.map((r) => `| ${r.repo}#${r.pr} | ${r.action} | ${esc(r.reason)} |`).join("\n") + "\n"
    : `No open \`${label}\` PRs in ${repos.join(", ")}.\n`;
  fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, md);
}
process.exit(errors ? 1 : 0);
