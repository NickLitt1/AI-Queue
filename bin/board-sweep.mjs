#!/usr/bin/env node
// Move board items whose issue or PR is closed or merged to Done. The job's own Done/In review is
// set when the agent finishes, but the PR merges (and the issue closes) later, outside any job.
// GitHub's built-in "Item closed" workflow only sets the Status field, not ours.
//
//   board-sweep.mjs --owner <login> --project-number N [--projects '{"owner/repo":M}'] [--field Agent] [--dry-run]
import { spawnSync } from "node:child_process";
import { boardsToSweep, sweepValue } from "../lib/board-sweep.mjs";

function arg(name, dflt) {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : dflt;
}
const owner = arg("--owner", "");
const fieldName = arg("--field", "Agent");
const dryRun = process.argv.includes("--dry-run");
const boards = boardsToSweep(arg("--project-number", ""), arg("--projects", ""));
const ghCmd = (process.env.AIQ_GH || "gh").split(" ").filter(Boolean);

function gh(args) {
  const r = spawnSync(ghCmd[0], [...ghCmd.slice(1), ...args], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`gh ${args.slice(0, 2).join(" ")}: ${(r.stderr || r.stdout).trim().slice(0, 300)}`);
  return r.stdout;
}

const QUERY = `query($owner:String!,$n:Int!,$field:String!,$after:String){
  repositoryOwner(login:$owner){ ... on ProjectV2Owner { projectV2(number:$n){
    id
    field(name:$field){ ... on ProjectV2SingleSelectField { id options { id name } } }
    items(first:100, after:$after){
      pageInfo{ hasNextPage endCursor }
      nodes{ id
        fieldValueByName(name:$field){ ... on ProjectV2ItemFieldSingleSelectValue { name } }
        content{ ... on Issue { state url } ... on PullRequest { state url } } }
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
      const args = ["api", "graphql", "-f", `query=${QUERY}`, "-f", `owner=${owner}`, "-F", `n=${n}`, "-f", `field=${fieldName}`];
      if (after) args.push("-f", `after=${after}`);
      const p = JSON.parse(gh(args)).data?.repositoryOwner?.projectV2;
      if (!p) throw new Error(`no project ${owner}/${n}`);
      project ??= p;
      for (const item of p.items.nodes) {
        const value = sweepValue(item);
        if (value) moves.push({ item, value });
      }
      after = p.items.pageInfo.hasNextPage ? p.items.pageInfo.endCursor : null;
    } while (after);

    const field = project.field;
    if (!field?.id) throw new Error(`no single-select field "${fieldName}" on ${owner}/${n}`);
    for (const { item, value } of moves) {
      const option = field.options.find((o) => o.name === value);
      if (!option) throw new Error(`field "${fieldName}" has no option "${value}"`);
      console.log(`board-sweep: ${owner}/${n}: ${item.content.url}: ${item.fieldValueByName.name} -> ${value}${dryRun ? " (dry run)" : ""}`);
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
