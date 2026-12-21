#!/usr/bin/env node
// Makes a Projects (v2) board ready for AI-Queue: creates the project if asked, makes sure the
// single-select field the runs move (default "Agent") exists with every column, adds the "Gated
// until" Date field the sweep reads for Time gated items, and links the project to the control
// repo. Prints the project number on the last line of stdout.
//
//   setup-board.mjs --owner <login> (--number <n> | --create "<title>") [--field Agent]
//                   [--link-repo owner/name] [--dry-run]
//
// Uses `gh project ...` and `gh api graphql`. Needs a gh login with the `project` scope
// (`gh auth refresh -s project`). AIQ_GH overrides the gh command (split on spaces).
// An existing field that lacks some columns gets them appended (#49). updateProjectV2Field replaces
// the whole option list, so every existing option is sent back unchanged, in order and with its id:
// options keep their values when sent back with their ids (only an option sent without its id gets a
// new id, and the items on it lose their value). Every item's value is snapshotted first and compared
// afterwards; any change is restored by option name and the run exits non-zero.
import { spawnSync } from "node:child_process";
import { ghFailure, runGh } from "../lib/gh-run.mjs";

// New columns go at the end: an existing board keeps its options in order, and setup-board appends
// the missing ones after them (Blocked came with #43).
export const COLUMNS = ["Ready", "Running", "In review", "Needs human", "Time gated", "Done", "Failed", "Blocked"];
/** The color a column gets when setup-board appends it to an existing field. */
export const COLUMN_COLORS = {
  Ready: "BLUE", Running: "YELLOW", "In review": "PURPLE", "Needs human": "ORANGE",
  "Time gated": "GRAY", Done: "GREEN", Failed: "RED", Blocked: "PINK",
};
export const GATE_FIELD = "Gated until";

function arg(name) {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : undefined;
}

const owner = arg("--owner");
let number = arg("--number");
const createTitle = arg("--create");
const fieldName = arg("--field") ?? "Agent";
const linkRepo = arg("--link-repo");
const dryRun = process.argv.includes("--dry-run");
const ghCmd = (process.env.AIQ_GH || "gh").split(" ").filter(Boolean);

function fail(msg) {
  console.error(`setup-board: ${msg}`);
  process.exit(1);
}
if (!owner) fail("--owner is required");
if (!number === !createTitle) fail("give exactly one of --number or --create");
if (number && !/^\d+$/.test(number)) fail("--number must be a number");
if (linkRepo && !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(linkRepo)) fail("--link-repo must be owner/name");

function gh(args, opts = {}) {
  const r = runGh(ghCmd, args, opts);
  if (r.status !== 0) {
    if (r.error || r.status === null) throw new Error(ghFailure(r, `gh ${args.slice(0, 2).join(" ")} failed`));
    const err = (r.stderr || r.stdout || "").trim();
    const hint = /scope|INSUFFICIENT_SCOPES|project/i.test(err) ? " (does the gh login have the `project` scope? gh auth refresh -s project)" : "";
    throw new Error(`gh ${args.slice(0, 2).join(" ")} failed: ${err.slice(0, 400)}${hint}`);
  }
  return r.stdout;
}

/** One GraphQL call; the request goes on stdin so option lists and ids stay off the command line. */
function graphql(query, variables) {
  const out = gh(["api", "graphql", "--input", "-"], { input: JSON.stringify({ query, variables }) });
  const j = JSON.parse(out);
  if (j.errors?.length) throw new Error(`graphql: ${j.errors.map((e) => e.message).join("; ").slice(0, 400)}`);
  return j.data;
}

// repositoryOwner(login:) ... on ProjectV2Owner reaches user- and organization-owned projects alike;
// user(login:) alone fails for an organization (NickLitt1 is one).
const OPTIONS_Q = `query($o:String!,$n:Int!,$f:String!){ repositoryOwner(login:$o){ ... on ProjectV2Owner { projectV2(number:$n){
  id field(name:$f){ ... on ProjectV2SingleSelectField { id name options { id name color description } } } } } } }`;
const ITEMS_Q = `query($o:String!,$n:Int!,$f:String!,$after:String){ repositoryOwner(login:$o){ ... on ProjectV2Owner { projectV2(number:$n){
  items(first:100, after:$after){ pageInfo { hasNextPage endCursor }
    nodes { id fieldValueByName(name:$f){ ... on ProjectV2ItemFieldSingleSelectValue { name optionId } } } } } } } }`;
const UPDATE_FIELD_M = `mutation($input:UpdateProjectV2FieldInput!){ updateProjectV2Field(input:$input){ projectV2Field { ... on ProjectV2SingleSelectField { id } } } }`;
const SET_VALUE_M = `mutation($input:UpdateProjectV2ItemFieldValueInput!){ updateProjectV2ItemFieldValue(input:$input){ projectV2Item { id } } }`;
const CLEAR_VALUE_M = `mutation($input:ClearProjectV2ItemFieldValueInput!){ clearProjectV2ItemFieldValue(input:$input){ projectV2Item { id } } }`;

function readField() {
  const p = graphql(OPTIONS_Q, { o: owner, n: Number(number), f: fieldName })?.repositoryOwner?.projectV2;
  if (!p?.field?.id) throw new Error(`could not read field ${fieldName} of project ${owner}#${number}`);
  return { projectId: p.id, field: p.field };
}

/** itemId → option name (null when the item has no value), every item, 100 per page. */
function snapshot() {
  const values = new Map();
  let after = null;
  for (;;) {
    const items = graphql(ITEMS_Q, { o: owner, n: Number(number), f: fieldName, after })?.repositoryOwner?.projectV2?.items;
    if (!items) throw new Error(`could not read the items of project ${owner}#${number}`);
    for (const it of items.nodes) values.set(it.id, it.fieldValueByName?.name ?? null);
    if (!items.pageInfo.hasNextPage) return values;
    after = items.pageInfo.endCursor;
  }
}

/**
 * Appends the missing COLUMNS to the field. Existing options go back unchanged (id, name, color,
 * description) and in order; new ones have no id, a color from COLUMN_COLORS and an empty
 * description. Throws, after restoring, if any item's value changed.
 */
function addColumns() {
  const { projectId, field } = readField();
  const have = new Set(field.options.map((o) => o.name.toLowerCase()));
  const missing = COLUMNS.filter((c) => !have.has(c.toLowerCase()));
  if (!missing.length) return console.log(`setup-board: field ${fieldName} has every column`);
  const before = snapshot();
  const options = [
    ...field.options.map((o) => ({ id: o.id, name: o.name, color: o.color, description: o.description ?? "" })),
    ...missing.map((name) => ({ name, color: COLUMN_COLORS[name] ?? "GRAY", description: "" })),
  ];
  graphql(UPDATE_FIELD_M, { input: { fieldId: field.id, singleSelectOptions: options } });
  const after = snapshot();
  const changed = [...before].filter(([id, name]) => after.has(id) && after.get(id) !== name);
  if (!changed.length) {
    console.log(`setup-board: added to field ${fieldName}: ${missing.join(", ")} (${before.size} item values unchanged)`);
    return;
  }
  // Restore each changed item by option name from the snapshot.
  const byName = new Map(readField().field.options.map((o) => [o.name, o.id]));
  const lines = [];
  for (const [itemId, name] of changed) {
    let restored = "restored";
    try {
      if (name === null) graphql(CLEAR_VALUE_M, { input: { projectId, itemId, fieldId: field.id } });
      else if (!byName.has(name)) restored = "NOT restored: option gone";
      else graphql(SET_VALUE_M, { input: { projectId, itemId, fieldId: field.id, value: { singleSelectOptionId: byName.get(name) } } });
    } catch (e) {
      restored = `NOT restored: ${String(e.message).slice(0, 120)}`;
    }
    lines.push(`${itemId}: ${name ?? "(none)"} -> ${after.get(itemId) ?? "(none)"} (${restored})`);
  }
  throw new Error(`adding ${missing.join(", ")} to field ${fieldName} changed ${changed.length} of ${before.size} item values:\n  ${lines.join("\n  ")}`);
}

/**
 * A Board view whose columns are the field: the project's default view uses Status, so without it
 * the columns the runs move (In review, Needs human...) are never shown. The REST views API can
 * create one (it can't edit or delete views), so it's only created when none exists.
 */
function ensureView() {
  const manual = `in the project, add a Board view with columns by ${fieldName}`;
  try {
    const q = `query($o:String!,$n:Int!,$f:String!){ repositoryOwner(login:$o){ ... on ProjectV2Owner { projectV2(number:$n){
      field(name:$f){ ... on ProjectV2SingleSelectField { databaseId } }
      views(first:50){ nodes { layout verticalGroupByFields(first:3){ nodes { ... on ProjectV2SingleSelectField { name } } } } } } } } }`;
    const p = JSON.parse(gh(["api", "graphql", "-f", `query=${q}`, "-f", `o=${owner}`, "-F", `n=${number}`, "-f", `f=${fieldName}`])).data?.repositoryOwner?.projectV2;
    const has = (p?.views?.nodes ?? []).some((v) => v.layout === "BOARD_LAYOUT" && v.verticalGroupByFields.nodes.some((f) => f.name === fieldName));
    if (has) return console.log(`setup-board: a Board view with columns by ${fieldName} exists`);
    if (dryRun) return console.log(`setup-board: would add a Board view "${fieldName} board" with columns by ${fieldName}`);
    const fieldId = p?.field?.databaseId;
    if (!fieldId) throw new Error(`no database id for field ${fieldName}`);
    const kind = JSON.parse(gh(["api", `users/${owner}`])).type === "Organization" ? "orgs" : "users";
    const url = JSON.parse(gh(["api", "-X", "POST", `${kind}/${owner}/projectsV2/${number}/views`, "-f", `name=${fieldName} board`,
      "-f", "layout=board", "-F", `vertical_group_by[]=${fieldId}`])).html_url;
    console.log(`setup-board: added a Board view with columns by ${fieldName}: ${url}`);
  } catch (e) {
    console.log(`setup-board: could not add the board view (${String(e.message).slice(0, 200)}); one manual step: ${manual}`);
  }
}

try {
  if (createTitle) {
    const list = JSON.parse(gh(["project", "list", "--owner", owner, "--format", "json", "--limit", "200"]));
    const found = list.projects.find((p) => p.title === createTitle && !p.closed);
    if (found) {
      number = String(found.number);
      console.log(`setup-board: using existing project "${createTitle}" (#${number})`);
    } else if (dryRun) {
      console.log(`setup-board: would create project "${createTitle}" under ${owner}, add field ${fieldName} (${COLUMNS.join(", ")})`);
      if (linkRepo) console.log(`setup-board: would link the project to ${linkRepo}`);
      console.log("?"); // the number line callers read
      process.exit(0);
    } else {
      const p = JSON.parse(gh(["project", "create", "--owner", owner, "--title", createTitle, "--format", "json"]));
      number = String(p.number);
      console.log(`setup-board: created project "${createTitle}" (#${number}, private)`);
    }
  }

  const fields = JSON.parse(gh(["project", "field-list", number, "--owner", owner, "--format", "json", "--limit", "100"]));
  const field = fields.fields.find((f) => f.name === fieldName);
  if (!field) {
    if (dryRun) console.log(`setup-board: would add field ${fieldName} (${COLUMNS.join(", ")})`);
    else {
      gh([
        "project", "field-create", number, "--owner", owner,
        "--name", fieldName, "--data-type", "SINGLE_SELECT",
        "--single-select-options", COLUMNS.join(","),
      ]);
      console.log(`setup-board: added field ${fieldName} (${COLUMNS.join(", ")})`);
    }
  } else if (field.type !== "ProjectV2SingleSelectField") {
    fail(`field "${fieldName}" exists but is not single-select (${field.type}); pick another --field`);
  } else {
    const have = new Set((field.options ?? []).map((o) => o.name.toLowerCase()));
    const missing = COLUMNS.filter((c) => !have.has(c.toLowerCase()));
    if (!missing.length) console.log(`setup-board: field ${fieldName} has every column`);
    else if (dryRun) console.log(`setup-board: would add to field ${fieldName}: ${missing.join(", ")} (existing options sent back with their ids, so their values stay)`);
    else addColumns();
  }

  // Time gated: the date the gate opens. Adding a field never touches existing values.
  const gate = fields.fields.find((f) => f.name === GATE_FIELD);
  if (!gate) {
    if (dryRun) console.log(`setup-board: would add Date field ${GATE_FIELD}`);
    else {
      gh(["project", "field-create", number, "--owner", owner, "--name", GATE_FIELD, "--data-type", "DATE"]);
      console.log(`setup-board: added Date field ${GATE_FIELD}`);
    }
  } else if (gate.type !== "ProjectV2Field" || (gate.dataType && gate.dataType !== "DATE")) {
    console.log(`setup-board: WARNING field ${GATE_FIELD} exists but is not a Date field (${gate.type}); the sweep ignores it`);
  } else console.log(`setup-board: Date field ${GATE_FIELD} exists`);

  if (linkRepo) {
    if (dryRun) console.log(`setup-board: would link the project to ${linkRepo}`);
    else {
      const r = spawnSync(ghCmd[0], [...ghCmd.slice(1), "project", "link", number, "--owner", owner, "--repo", linkRepo], { encoding: "utf8" });
      // Linking twice is harmless; a failure here only loses the shortcut from the repo's Projects tab.
      console.log(r.status === 0 ? `setup-board: linked to ${linkRepo}` : `setup-board: could not link to ${linkRepo} (${(r.stderr || "").trim().slice(0, 200)})`);
    }
  }
  ensureView();
  console.log(number);
} catch (e) {
  fail(e.message);
}
