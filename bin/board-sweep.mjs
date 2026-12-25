#!/usr/bin/env node
// Move finished board items to Done: the issue or PR closed or merged, the issue's own PR merged,
// or Needs human / Blocked / Failed left untouched for --stale-days (see lib/board-sweep.mjs). The job's own
// value is set when the agent finishes; these happen later, outside any job. GitHub's built-in
// "Item closed" workflow only sets the Status field, not ours. It also moves items in and out of
// Time gated by their --gate-field date, judged in --tz (default $AIQ_TZ, else UTC). An open item
// in any column but Running goes to Time gated while that date is still ahead, including Done.
//
//   board-sweep.mjs --owner <login> --project-number N [--projects '{"owner/repo":M}'] [--field Agent]
//                   [--stale-days 3] [--gate-field "Gated until"] [--tz America/New_York] [--dry-run]
import { DEFAULT_GATE_FIELD, DEFAULT_STALE_DAYS, boardsToSweep, sweepDecision } from "../lib/board-sweep.mjs";
import { ghFailure, runGh } from "../lib/gh-run.mjs";

function arg(name, dflt) {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : dflt;
}
const owner = arg("--owner", "");
const fieldName = arg("--field", "Agent");
const gateField = arg("--gate-field", "") || DEFAULT_GATE_FIELD;
const tz = arg("--tz", "") || process.env.AIQ_TZ || "UTC";
const dryRun = process.argv.includes("--dry-run");
const staleRaw = arg("--stale-days", "");
const staleDays = staleRaw === "" ? DEFAULT_STALE_DAYS : Number(staleRaw);
const boards = boardsToSweep(arg("--project-number", ""), arg("--projects", ""));
const ghCmd = (process.env.AIQ_GH || "gh").split(" ").filter(Boolean);

function gh(args) {
  const r = runGh(ghCmd, args);
  if (r.status !== 0) throw new Error(ghFailure(r, `gh ${args.slice(0, 2).join(" ")}`));
  return r.stdout;
}

const QUERY = `query($owner:String!,$n:Int!,$field:String!,$gate:String!,$after:String){
  repositoryOwner(login:$owner){ ... on ProjectV2Owner { projectV2(number:$n){
    id
    field(name:$field){ ... on ProjectV2SingleSelectField { id options { id name } } }
    items(first:50, after:$after){
      pageInfo{ hasNextPage endCursor }
      nodes{ id
        fieldValueByName(name:$field){ ... on ProjectV2ItemFieldSingleSelectValue { name updatedAt } }
        gate: fieldValueByName(name:$gate){ ... on ProjectV2ItemFieldDateValue { date } }
        content{
          ... on PullRequest { state url }
          ... on Issue { state url number repository{ nameWithOwner }
            closedByPullRequestsReferences(first:10, includeClosedPrs:true){ nodes{ number merged mergedAt } }
            timelineItems(last:20, itemTypes:[CROSS_REFERENCED_EVENT]){ nodes{ ... on CrossReferencedEvent {
              source{ ... on PullRequest { number title body merged mergedAt repository{ nameWithOwner } } } } } } } } }
    } } } } }`;

if (!owner || !boards.length) {
  console.log("board-sweep: no board configured; nothing to do");
  process.exit(0);
}

let errors = 0;
for (const n of boards) {
  try {
    let after = null;
    let project = null;
    const moves = [];
    do {
      const args = ["api", "graphql", "-f", `query=${QUERY}`, "-f", `owner=${owner}`, "-F", `n=${n}`, "-f", `field=${fieldName}`,
        "-f", `gate=${gateField}`];
      if (after) args.push("-f", `after=${after}`);
      const p = JSON.parse(gh(args)).data?.repositoryOwner?.projectV2;
      if (!p) throw new Error(`no project ${owner}/${n}`);
      project ??= p;
      for (const item of p.items.nodes) {
        const d = sweepDecision(item, { staleDays, tz });
        if (d) moves.push({ item, ...d });
      }
      after = p.items.pageInfo.hasNextPage ? p.items.pageInfo.endCursor : null;
    } while (after);

    const field = project.field;
    if (!field?.id) throw new Error(`no single-select field "${fieldName}" on ${owner}/${n}`);
    for (const { item, value, why } of moves) {
      const option = field.options.find((o) => o.name === value);
      if (!option) {
        // One missing column (a board set up before Time gated) must not stop the other moves.
        console.log(`::warning title=board-sweep ${owner}/${n}::${item.content.url}: field "${fieldName}" has no option "${value}" (${why}); add the column (setup-board.mjs)`);
        errors++;
        continue;
      }
      console.log(`board-sweep: ${owner}/${n}: ${item.content.url}: ${item.fieldValueByName.name} -> ${value} (${why})${dryRun ? " (dry run)" : ""}`);
      if (dryRun) continue;
      gh(["project", "item-edit", "--id", item.id, "--project-id", project.id, "--field-id", field.id,
        "--single-select-option-id", option.id]);
    }
    if (!moves.length) console.log(`board-sweep: ${owner}/${n}: nothing to move`);
  } catch (e) {
    console.log(`::warning title=board-sweep ${owner}/${n}::${String(e.message).replace(/\r?\n/g, " ")}`);
    errors++;
  }
}
process.exit(errors ? 1 : 0);
