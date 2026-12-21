#!/usr/bin/env node
// Sets a single-select field on a GitHub Projects (v2) board for one issue or PR.
//
//   board.mjs --owner <login> --project <number> --url <issue-or-pr-url> --field <name> --value <option>
//             [--fallback <option>] [--date-field "Gated until" --date YYYY-MM-DD]
//
// --fallback: options (comma list, first one the field has wins) to set instead when the field has
// no --value option (a board set up before the Blocked column), or when the --date write can't be
// done. The step then still lands somewhere.
// --date: also sets the Date field --date-field (default "Gated until") on the item, before the
// single-select, so a Time gated item never sits on the board without its date. A value that isn't
// a real YYYY-MM-DD date is ignored with a warning and the fallback column is used.
//
// Uses only `gh project ...` subcommands (no raw GraphQL), so it works through wrappers that
// restrict gh to those, such as a GitHub App bot wrapper. Set AIQ_GH to the command to run
// (split on spaces, e.g. "node scripts/gh-bot.mjs"); default "gh". The token needs project access.
// The item is added to the board if it is not on it yet (item-add is idempotent).
// Exit 0 on success, 1 on any failure (the workflow step treats board errors as non-fatal).
import fs from "node:fs";
import { ghFailure, runGh } from "../lib/gh-run.mjs";

function arg(name) {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : undefined;
}

const owner = arg("--owner");
const project = arg("--project");
const url = arg("--url");
const fieldName = arg("--field") ?? "Agent";
const value = arg("--value");
const fallback = arg("--fallback");
const dateField = arg("--date-field") || "Gated until";
const date = arg("--date") ?? "";
const dryRun = process.argv.includes("--dry-run");

for (const [k, v] of Object.entries({ owner, project, url, value })) {
  if (!v) {
    console.error(`board: --${k} is required`);
    process.exit(1);
  }
}

const ghCmd = (process.env.AIQ_GH || "gh").split(" ").filter(Boolean);

function gh(args) {
  const r = runGh(ghCmd, args);
  if (r.status !== 0) {
    throw new Error(ghFailure(r, `gh ${args.slice(0, 2).join(" ")} failed`));
  }
  return r.stdout;
}

/** Is "YYYY-MM-DD" a real calendar date? */
function isDate(s) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

function warn(title, msg) {
  console.log(`::warning title=${title}::${String(msg).replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A")}`);
}

try {
  const proj = JSON.parse(gh(["project", "view", project, "--owner", owner, "--format", "json"]));
  const fields = JSON.parse(gh(["project", "field-list", project, "--owner", owner, "--format", "json", "--limit", "100"]));
  const field = fields.fields.find((f) => f.name === fieldName);
  if (!field) throw new Error(`no field "${fieldName}" on project ${owner}/${project} (see docs/pilot.md to create it)`);
  const findOption = (v) => (v ? (field.options ?? []).find((o) => o.name.toLowerCase() === v.toLowerCase()) : undefined);
  const names = (field.options ?? []).map((o) => o.name).join(", ");
  const findFallback = () => (fallback ?? "").split(",").map((v) => findOption(v.trim())).find(Boolean);
  let option = findOption(value);
  if (!option) {
    const fb = findFallback();
    if (!fb) throw new Error(`field "${fieldName}" has no option "${value}" (has: ${names || "none"})`);
    warn("Board column missing", `field "${fieldName}" has no option "${value}"; set ${fb.name} instead (add the column: setup-board.mjs)`);
    option = fb;
  }

  // The date goes with the asked-for column only (a fallback column doesn't need it).
  let dateTarget = null;
  if (date && option.name.toLowerCase() === value.toLowerCase()) {
    const df = fields.fields.find((f) => f.name === dateField);
    const why = !isDate(date)
      ? `"${date}" is not a YYYY-MM-DD date`
      : !df
        ? `no field "${dateField}" on project ${owner}/${project} (setup-board.mjs adds it)`
        : df.type !== "ProjectV2Field" || (df.dataType && df.dataType !== "DATE")
          ? `field "${dateField}" is not a Date field`
          : null;
    if (why) {
      const fb = findFallback();
      if (!fb) throw new Error(`can't set ${dateField}: ${why}`);
      warn("Board date not set", `can't set ${dateField}: ${why}; set ${fb.name} instead of ${option.name}`);
      option = fb;
    } else dateTarget = df;
  }

  if (dryRun) {
    console.log(`board: would set ${dateTarget ? `${dateField}=${date} and ` : ""}${fieldName}=${option.name} for ${url} on ${owner}/${project}`);
    process.exit(0);
  }
  const item = JSON.parse(gh(["project", "item-add", project, "--owner", owner, "--url", url, "--format", "json"]));
  if (dateTarget) {
    try {
      gh(["project", "item-edit", "--id", item.id, "--project-id", proj.id, "--field-id", dateTarget.id, "--date", date]);
      console.log(`board: ${dateField}=${date} for ${url}`);
    } catch (e) {
      const fb = findFallback();
      if (!fb) throw e;
      warn("Board date not set", `${dateField}=${date} failed (${e.message}); set ${fb.name} instead of ${option.name}`);
      option = fb;
    }
  }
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
