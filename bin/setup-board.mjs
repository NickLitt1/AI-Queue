#!/usr/bin/env node
// Makes a Projects (v2) board ready for AI-Queue: creates the project if asked, makes sure the
// single-select field the runs move (default "Agent") exists with every column, and links the
// project to the control repo. Prints the project number on the last line of stdout.
//
//   setup-board.mjs --owner <login> (--number <n> | --create "<title>") [--field Agent]
//                   [--link-repo owner/name] [--dry-run]
//
// Uses only `gh project ...` subcommands. Needs a gh login with the `project` scope
// (`gh auth refresh -s project`). AIQ_GH overrides the gh command (split on spaces).
// An existing field that lacks some columns is reported, not changed: editing a single-select's
// options through the API replaces them, which would clear the column on every item.
import { spawnSync } from "node:child_process";

export const COLUMNS = ["Ready", "Running", "In review", "Needs human", "Done", "Failed"];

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

function gh(args) {
  const r = spawnSync(ghCmd[0], [...ghCmd.slice(1), ...args], { encoding: "utf8" });
  if (r.status !== 0) {
    const err = (r.stderr || r.stdout || "").trim();
    const hint = /scope|INSUFFICIENT_SCOPES|project/i.test(err) ? " (does the gh login have the `project` scope? gh auth refresh -s project)" : "";
    throw new Error(`gh ${args.slice(0, 2).join(" ")} failed: ${err.slice(0, 400)}${hint}`);
  }
  return r.stdout;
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
    if (missing.length) {
      console.log(`setup-board: WARNING field ${fieldName} lacks: ${missing.join(", ")}. Add them in the project's field settings (not changed here: an API edit would clear every item's value).`);
    } else console.log(`setup-board: field ${fieldName} has every column`);
  }

  if (linkRepo) {
    if (dryRun) console.log(`setup-board: would link the project to ${linkRepo}`);
    else {
      const r = spawnSync(ghCmd[0], [...ghCmd.slice(1), "project", "link", number, "--owner", owner, "--repo", linkRepo], { encoding: "utf8" });
      // Linking twice is harmless; a failure here only loses the shortcut from the repo's Projects tab.
      console.log(r.status === 0 ? `setup-board: linked to ${linkRepo}` : `setup-board: could not link to ${linkRepo} (${(r.stderr || "").trim().slice(0, 200)})`);
    }
  }
  console.log("setup-board: one manual step: in the project, add a Board view grouped by " + fieldName + " (the API can't create views).");
  console.log(number);
} catch (e) {
  fail(e.message);
}
