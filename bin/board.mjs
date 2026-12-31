#!/usr/bin/env node
// Sets a single-select field on a GitHub Projects (v2) board for one issue or PR.
//
//   board.mjs --owner <login> --project <number> --url <issue-or-pr-url> --field <name> --value <option>
//             [--fallback <option>] [--date-field "Gated until" --date YYYY-MM-DD]
//             [--keep-time-gate] [--tz America/New_York]
//
// --fallback: options (comma list, first one the field has wins) to set instead when the field has
// no --value option (a board set up before the Blocked column), or when the --date write can't be
// done. The step then still lands somewhere.
// --date: also sets the Date field --date-field (default "Gated until") on the item, before the
// single-select, so a Time gated item never sits on the board without its date. A value that isn't
// a real YYYY-MM-DD date is ignored with a warning and the fallback column is used.
// --keep-time-gate: the job's final column. If this item's Gated until is still after today
// (--tz, else $AIQ_TZ, else UTC), leave it Time gated instead of writing --value, and don't
// touch the date. The result is already in the log and the repo finish hook (issue #38). A
// --value of Time gated still writes, so a run that sets its own gated-until= date does.
// Reading the current date is one `gh api graphql` call on that issue or PR (not a full-board
// list). If the read fails, the step sets --value as usual; the sweep puts an open Done item
// with a future date back to Time gated.
//
// The column writes use `gh project ...` subcommands (no raw GraphQL), so they work through
// wrappers that restrict gh to those, such as a GitHub App bot wrapper. Set AIQ_GH to the
// command to run (split on spaces, e.g. "node scripts/gh-bot.mjs"); default "gh". The token
// needs project access.
// The item is added to the board if it is not on it yet (item-add is idempotent).
// Exit 0 on success, 1 on any failure (the workflow step treats board errors as non-fatal).
import fs from "node:fs";
import { dayIn, gateStillShut, TIME_GATED } from "../lib/board-sweep.mjs";
import { ghFailure, runGh } from "../lib/gh-run.mjs";

function arg(name) {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : undefined;
}

const owner = arg("--owner");
const project = arg("--project");
const url = arg("--url");
const fieldName = arg("--field") ?? "Agent";
let value = arg("--value");
const fallback = arg("--fallback");
const dateField = arg("--date-field") || "Gated until";
let date = arg("--date") ?? "";
const dryRun = process.argv.includes("--dry-run");
const keepTimeGate = process.argv.includes("--keep-time-gate");
const tz = arg("--tz") || process.env.AIQ_TZ || "UTC";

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

function note(line) {
  console.log(line);
  if (!process.env.GITHUB_STEP_SUMMARY) return;
  try { fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, line + "\n"); } catch {}
}

/**
 * This issue or PR's column and Gated until on this project, or null when it isn't on the
 * project (or the read failed; the caller then sets --value). One item, not the whole board.
 */
function readGate() {
  const on = /\/pull\/\d+\/?$/.test(url) ? "PullRequest" : "Issue";
  const q = `query($url:URI!,$field:String!,$gate:String!){
    resource(url:$url){ ... on ${on} { projectItems(first:100){ nodes{
      project{ number owner{ ... on Organization { login } ... on User { login } } }
      column: fieldValueByName(name:$field){ ... on ProjectV2ItemFieldSingleSelectValue { name } }
      gate: fieldValueByName(name:$gate){ ... on ProjectV2ItemFieldDateValue { date } }
    } } } } }`;
  let data;
  try {
    data = JSON.parse(gh(["api", "graphql", "-f", `query=${q}`, "-f", `url=${url}`, "-f", `field=${fieldName}`, "-f", `gate=${dateField}`]));
  } catch (e) {
    warn("Board gate not read", `${e.message}; setting ${value} anyway`);
    return null;
  }
  if (data.errors?.length) {
    warn("Board gate not read", `${data.errors.map((e) => e.message).join("; ")}; setting ${value} anyway`);
    return null;
  }
  const nodes = data.data?.resource?.projectItems?.nodes ?? [];
  const hit = nodes.find((n) => String(n?.project?.number) === String(project) && (n?.project?.owner?.login ?? "").toLowerCase() === owner.toLowerCase());
  if (!hit) return null;
  return { column: hit.column?.name ?? null, gate: hit.gate?.date ?? null };
}

try {
  // A shut gate wins over the result column. A run whose own result is Time gated still
  // writes that column and its date below. `keptGate` is the date to preserve.
  let keptGate = null;
  if (keepTimeGate && value.toLowerCase() !== TIME_GATED.toLowerCase()) {
    const cur = readGate();
    if (cur && gateStillShut(cur.gate, dayIn(Date.now(), tz))) {
      if ((cur.column ?? "").toLowerCase() === TIME_GATED.toLowerCase()) {
        note(`board: keeping ${fieldName}=${TIME_GATED} until ${cur.gate} (not ${value}) for ${url}`);
        process.exit(0);
      }
      keptGate = cur.gate;
    }
  }

  const proj = JSON.parse(gh(["project", "view", project, "--owner", owner, "--format", "json"]));
  const fields = JSON.parse(gh(["project", "field-list", project, "--owner", owner, "--format", "json", "--limit", "100"]));
  const field = fields.fields.find((f) => f.name === fieldName);
  if (!field) throw new Error(`no field "${fieldName}" on project ${owner}/${project} (see docs/pilot.md to create it)`);
  const findOption = (v) => (v ? (field.options ?? []).find((o) => o.name.toLowerCase() === v.toLowerCase()) : undefined);
  const names = (field.options ?? []).map((o) => o.name).join(", ");
  const findFallback = () => (fallback ?? "").split(",").map((v) => findOption(v.trim())).find(Boolean);
  if (keptGate) {
    if (findOption(TIME_GATED)) {
      note(`board: ${dateField} ${keptGate} is still ahead; ${fieldName}=${TIME_GATED} instead of ${value} for ${url}`);
      value = TIME_GATED;
      date = "";
    } else {
      warn("Board column missing", `field "${fieldName}" has no option "${TIME_GATED}"; set ${value} anyway (add the column: setup-board.mjs)`);
    }
  }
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
    // Same as track-pr: the summary is Markdown, so a gh error goes in an indented code block
    // and text like `<owner>/<name>` is not dropped.
    const shown = String(e.message).replace(/\r?\n/g, " ");
    try { fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `Board not updated:\n\n    ${shown}\n`); } catch {}
  }
  process.exit(1);
}
