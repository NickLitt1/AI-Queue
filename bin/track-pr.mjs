#!/usr/bin/env node
// After an agent run: if the agent's final text links a PR in the target repo, mark that PR as
// agent-managed so the watcher (bin/watch-prs.mjs) wakes an agent when its CI fails:
//   - add the `ai-queue` label (created in the repo if missing);
//   - post one origin marker comment: <!-- aiq:origin issue=<n> agent=<a> model=<m> -->
//     (once per PR; agent only when the job named one).
// Removing the label stops the watcher for that PR.
//
//   track-pr.mjs --repo owner/name --result result.json [--issue N] [--agent A] [--model M] [--label ai-queue]
//
// Uses gh (GH_TOKEN if set, else the host login). Exit 0 even when there's nothing to track.
import fs from "node:fs";
import { MODEL_RE, NAME_RE } from "../lib/agents.mjs";
import { findPrUrl, parseMarkers } from "../lib/pr-watch.mjs";
import { ghFailure, runGh } from "../lib/gh-run.mjs";

function arg(name) {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : undefined;
}
const repo = arg("--repo");
const issue = arg("--issue") ?? "";
const agent = arg("--agent") ?? "";
const model = arg("--model") ?? "";
const label = arg("--label") ?? "ai-queue";

function gh(args, { allowFail = false } = {}) {
  const r = runGh(["gh"], args);
  if (r.status !== 0 && !allowFail) throw new Error(ghFailure(r, `gh ${args.slice(0, 2).join(" ")}`));
  return r;
}

try {
  if (!repo || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) throw new Error("--repo owner/name required");
  let text = "";
  try {
    text = JSON.parse(fs.readFileSync(arg("--result"), "utf8")).result ?? "";
  } catch {
    console.log("track-pr: no result; nothing to track");
    process.exit(0);
  }
  const pr = findPrUrl(text, repo);
  if (!pr) {
    console.log("track-pr: the run didn't link a PR in " + repo);
    process.exit(0);
  }
  const login = process.env.AIQ_LOGIN || gh(["api", "user", "-q", ".login"], { allowFail: true }).stdout.trim();
  if (!login) throw new Error("can't tell which login posts markers (set AIQ_LOGIN with an App token)");

  // -R on every `gh pr` call: a wrapper that mints a repo-scoped App token does not read the
  // repo out of a PR URL, and exits "pass --repo" instead of marking the PR.
  const view = JSON.parse(gh(["pr", "view", pr.url, "-R", repo, "--json", "state,labels,comments"]).stdout);
  if (view.state !== "OPEN") {
    console.log(`track-pr: ${pr.url} is ${view.state.toLowerCase()}; not tracking`);
    process.exit(0);
  }
  if (!view.labels.some((l) => l.name === label)) {
    gh(["label", "create", label, "-R", repo, "--color", "5319E7", "--description", "Opened by an AI-Queue agent; CI failures wake a fix round"], { allowFail: true });
    // REST, not `gh pr edit --add-label`: that one fails on Projects (classic) lookups.
    gh(["api", "-X", "POST", `repos/${repo}/issues/${pr.number}/labels`, "-f", `labels[]=${label}`, "--silent"]);
    console.log(`track-pr: labelled ${pr.url} ${label}`);
  }
  if (!parseMarkers(view.comments, login).origin) {
    const safeIssue = /^\d+$/.test(issue) ? issue : "";
    const safeModel = MODEL_RE.test(model) ? model : "";
    const safeAgent = NAME_RE.test(agent) ? ` agent=${agent}` : "";
    const body = `Opened by an AI-Queue agent. If CI fails, a fix round starts automatically (remove the \`${label}\` label to stop that).\n\n<!-- aiq:origin issue=${safeIssue || "none"}${safeAgent} model=${safeModel || "default"} -->`;
    gh(["pr", "comment", pr.url, "-R", repo, "--body", body]);
    console.log(`track-pr: origin marker posted on ${pr.url}`);
  }
} catch (e) {
  const msg = String(e.message).replace(/\r?\n/g, " ");
  // The step is continue-on-error, so a warning in the log is easy to miss and the PR is never watched.
  // The summary is Markdown. An indented code block keeps a wrapper error such as `<owner>/<name>`,
  // which GitHub would otherwise drop as an HTML tag.
  console.log(`::warning title=PR tracking failed::${msg}`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    try { fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `PR tracking failed:\n\n    ${msg}\n`); } catch {}
  }
  process.exit(0);
}
