#!/usr/bin/env node
// Sets a single-select field on a GitHub Projects (v2) board for one issue or PR.
//
//   board.mjs --owner <login> --project <number> --url <issue-or-pr-url> --field <name> --value <option>
//
// Uses only `gh project ...` subcommands (no raw GraphQL), so it works through wrappers that
// restrict gh to those, such as a GitHub App bot wrapper. Set AIQ_GH to the command to run
// (split on spaces, e.g. "node scripts/gh-bot.mjs"); default "gh". The token needs project access.
// The item is added to the board if it is not on it yet (item-add is idempotent).
// Exit 0 on success, 1 on any failure (the workflow step treats board errors as non-fatal).
import fs from "node:fs";
import { spawnSync } from "node:child_process";

function arg(name) {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : undefined;
}

const owner = arg("--owner");
const project = arg("--project");
const url = arg("--url");
const fieldName = arg("--field") ?? "Agent";
const value = arg("--value");
const dryRun = process.argv.includes("--dry-run");

for (const [k, v] of Object.entries({ owner, project, url, value })) {
  if (!v) {
    console.error(`board: --${k} is required`);
    process.exit(1);
  }
}

const ghCmd = (process.env.AIQ_GH || "gh").split(" ").filter(Boolean);

function gh(args) {
  const r = spawnSync(ghCmd[0], [...ghCmd.slice(1), ...args], { encoding: "utf8" });
  if (r.status !== 0) {
    throw new Error(`gh ${args.slice(0, 2).join(" ")} failed: ${(r.stderr || r.stdout || "").trim().slice(0, 400)}`);
  }
  return r.stdout;
}

try {
  const proj = JSON.parse(gh(["project", "view", project, "--owner", owner, "--format", "json"]));
  const fields = JSON.parse(gh(["project", "field-list", project, "--owner", owner, "--format", "json", "--limit", "100"]));
  const field = fields.fields.find((f) => f.name === fieldName);
  if (!field) throw new Error(`no field "${fieldName}" on project ${owner}/${project} (see docs/pilot.md to create it)`);
  const option = (field.options ?? []).find((o) => o.name.toLowerCase() === value.toLowerCase());
  if (!option) {
    const names = (field.options ?? []).map((o) => o.name).join(", ");
    throw new Error(`field "${fieldName}" has no option "${value}" (has: ${names || "none"})`);
  }
  if (dryRun) {
    console.log(`board: would set ${fieldName}=${option.name} for ${url} on ${owner}/${project}`);
    process.exit(0);
  }
  const item = JSON.parse(gh(["project", "item-add", project, "--owner", owner, "--url", url, "--format", "json"]));
  gh([
    "project", "item-edit",
    "--id", item.id,
    "--project-id", proj.id,
    "--field-id", field.id,
    "--single-select-option-id", option.id,
  ]);
  console.log(`board: ${fieldName}=${option.name} for ${url}`);
} catch (e) {
  console.error(`board: ${e.message}`);
  // Our own message (not agent output), so a workflow command is safe. Newlines would end the command.
  const msg = String(e.message).replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
  console.log(`::warning title=Board update failed::${msg}`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    try { fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `Board not updated: ${e.message}\n`); } catch {}
  }
  process.exit(1);
}
