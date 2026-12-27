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
import { decide, fixPrompt, parseMarkers } from "../lib/pr-watch.mjs";
import { NAME_RE } from "../lib/agents.mjs";
import { reviewPrompt } from "../lib/pr-review.mjs";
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

const has = (all, repo) => all.some((r) => r.toLowerCase() === repo.toLowerCase());
for (const repo of [...repos, ...reviewRepos.filter((r) => !has(repos, r))]) {
  const reviewing = has(reviewRepos, repo);
  let prs;
  try {
    prs = JSON.parse(gh([
      "pr", "list", "-R", repo, ...(reviewing ? [] : ["--label", label]), "--state", "open", "--limit", "100",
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
    // only when an agent's PR carries the label. A comment list this long may be cut off, and its markers lost.
    const review = reviewing && !pr.isCrossRepository && (mine || !pr.author?.is_bot) && (pr.comments ?? []).length < 100;
    if (!mine && !review) continue;
    const d = labels.includes(OFF) ? { action: "skip", reason: `label ${OFF}` }
      : decide(pr, { login, maxRounds, fixCi: mine && has(repos, repo), review: review ? { maxRounds: maxReviewRounds } : null });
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
      if (d.action === "review") {
        gh([
          "workflow", "run", reviewWorkflow, "-R", control,
          "-f", `repo=${repo}`, "-f", `pr=${pr.number}`, "-f", `sha=${pr.headRefOid}`, "-f", `round=${d.round}`,
          "-f", `agent=${reviewAgent}`, "-f", `model=${reviewModel}`,
          "-f", `prompt=${reviewPrompt({ repo, pr, round: d.round, previous: markers.reviewed })}`,
        ]);
        gh(["pr", "comment", pr.url, "--body",
          `AI-Queue: started review round ${d.round} of ${maxReviewRounds} on \`${pr.headRefOid.slice(0, 8)}\` (label \`${OFF}\` stops this).\n\n<!-- aiq:review sha=${pr.headRefOid} round=${d.round} -->`]);
      } else if (d.action === "fix") {
        const prompt = fixPrompt({ repo, pr, kind: d.kind, round: d.round, failed: d.failed, review: d.review });
        gh([
          "workflow", "run", workflow, "-R", control,
          "-f", `repo=${repo}`, "-f", `ref=${pr.headRefName}`, "-f", `pr=${pr.number}`, "-f", `issue=${origin.issue}`,
          "-f", `model=${origin.model}`,
          // Only when named: a control repo from before the agent input refuses the dispatch otherwise.
          ...(origin.agent ? ["-f", `agent=${origin.agent}`] : []), "-f", `prompt=${prompt}`,
        ]);
        const what = d.kind === "ci"
          ? `CI failed on \`${pr.headRefOid.slice(0, 8)}\` (${d.failed.map((f) => f.name).join(", ")})`
          : d.kind === "review" ? `review round ${d.round} has findings` : "the branch has merge conflicts";
        gh(["pr", "comment", pr.url, "--body",
          `AI-Queue: ${what}. Started ${d.kind === "review" ? "a fix round for them" : `fix round ${d.round} of ${maxRounds}`}.\n\n<!-- aiq:fix sha=${pr.headRefOid} round=${d.round} kind=${d.kind} -->`]);
      } else if (d.action === "give-up") {
        gh(["pr", "comment", pr.url, "--body",
          `AI-Queue: ${d.reason}. Leaving this PR for a human; no more automatic rounds.\n\n<!-- aiq:gave-up sha=${pr.headRefOid} -->`]);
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
