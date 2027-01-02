#!/usr/bin/env node
// Issue pickup, report only: prints which labelled issues could start a job now, and why each other one
// waits. It starts nothing and writes nothing to GitHub. lib/pickup.mjs decides.
//
//   pickup.mjs --control owner/ops --repos '{"owner/repo": {"label": "ai:ready", "max": 2}}'
//
// Uses the host gh login (or GH_TOKEN). Exits 1 when a setting is wrong or something couldn't be read.
import fs from "node:fs";
import { ghFailure, runGh } from "../lib/gh-run.mjs";
import { decidePickup, inOrder, jobsOf, parsePickup, startsAfter, waitsByLabel } from "../lib/pickup.mjs";
import { gateRefs } from "../lib/starts-after.mjs";

const arg = (name) => {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const control = arg("--control") ?? "";
if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(control)) {
  console.error("pickup: --control must be owner/repo");
  process.exit(1);
}
const { repos, problems } = parsePickup(arg("--repos"));
let errors = 0;
const warn = (msg) => {
  errors++;
  console.log(`::warning title=pickup::${String(msg).replace(/\s+/g, " ")}`);
};
problems.forEach(warn);

function api(path, jq) {
  const r = runGh(["gh"], ["api", path, "--paginate", "--jq", jq]);
  if (r.status !== 0) throw new Error(ghFailure(r, `gh api ${path}`));
  return r.stdout.split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

/** What `#n` is now, for "Starts after". */
function stateOf(repo, n) {
  const r = runGh(["gh"], ["api", `repos/${repo}/issues/${n}`, "--jq", "{state, isPr: (.pull_request != null), merged: (.pull_request.merged_at != null)}"]);
  if (r.status === 0) return JSON.parse(r.stdout);
  return /HTTP 404/.test(r.stderr) ? { missing: true } : { error: ghFailure(r, `#${n}`) };
}

/** Whether someone can manage a repo's issues (triage access or more). Asked once per person. */
function managerOf(repo) {
  const known = new Map();
  return (login) => {
    if (!known.has(login)) {
      const r = runGh(["gh"], ["api", `repos/${repo}/collaborators/${encodeURIComponent(login)}/permission`, "--jq", ".user.permissions.triage == true"]);
      // 404: no such account any more.
      if (r.status !== 0 && !/HTTP 404/.test(r.stderr)) throw new Error(ghFailure(r, `can't read what ${login} may do`));
      known.set(login, r.status === 0 && r.stdout.trim() === "true");
    }
    return known.get(login);
  };
}

const rows = [];
function row(repo, issue, what, why) {
  rows.push([`${repo}#${issue.number}`, what, why]);
  console.log(`${repo}#${issue.number}: ${what}: ${why}`);
}

let titles;
try {
  // In the order a run goes through them, so one that moves on between two calls isn't missed.
  titles = repos.length === 0 ? [] : ["requested", "waiting", "pending", "queued", "in_progress"].flatMap((s) =>
    api(`repos/${control}/actions/runs?status=${s}&per_page=100`, ".workflow_runs[].display_title | @json"));
} catch (e) {
  // Without them every issue could have a job already.
  warn(`can't read the control repo's runs, so nothing is picked: ${e.message}`);
}

for (const { repo, cfg } of titles ? repos : []) {
  try {
    const issues = api(`repos/${repo}/issues?state=open&labels=${encodeURIComponent(cfg.label)}&per_page=100`,
      ".[] | select(.pull_request == null) | {number, body, user: {login: .user.login}, labels: [.labels[].name]} | @json");
    let room = cfg.max - jobsOf(titles, repo);
    const seen = new Map();
    const manages = managerOf(repo);
    for (const issue of inOrder(issues, cfg)) {
      const byLabel = waitsByLabel(issue, cfg);
      if (byLabel) {
        row(repo, issue, "waits", byLabel);
        continue;
      }
      let d;
      try {
        const timeline = api(`repos/${repo}/issues/${issue.number}/timeline?per_page=100`,
          '.[] | select(.event == "labeled" or .event == "unlabeled" or .event == "commented" or .event == "cross-referenced") | @json');
        for (const n of gateRefs(startsAfter({ issue, timeline, cfg, manages }))) if (!seen.has(n)) seen.set(n, stateOf(repo, n));
        d = decidePickup({ repo, cfg, issue, timeline, titles, manages, lookup: (n) => seen.get(n) });
      } catch (e) {
        warn(`${repo}#${issue.number}: ${e.message}`);
        continue;
      }
      if (d.wait) row(repo, issue, "waits", d.wait);
      else if (room <= 0) row(repo, issue, "waits", `${repo} already has ${cfg.max} at once`);
      else {
        room--;
        row(repo, issue, "would start", `${cfg.skill || "agent"} job ${d.start}, approved by ${d.by}`);
      }
    }
  } catch (e) {
    warn(`${repo}: ${e.message}`);
  }
}
if (!rows.length) console.log("pickup: no labelled issues");
if (process.env.GITHUB_STEP_SUMMARY) {
  const cell = (s) => String(s).replace(/\|/g, "\\|").replace(/[<\r\n]/g, " ");
  fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY,
    `### Issue pickup (report only)\n\n| Issue | Now | Why |\n|---|---|---|\n${rows.map((r) => `| ${r.map(cell).join(" | ")} |`).join("\n")}\n`);
}
process.exit(errors ? 1 : 0);
