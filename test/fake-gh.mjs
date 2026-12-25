#!/usr/bin/env node
// Fake `gh project ...` for tests. State in $FAKE_GH_STATE (JSON); every call appended to state.calls.
import fs from "node:fs";
const file = process.env.FAKE_GH_STATE;
const st = JSON.parse(fs.readFileSync(file, "utf8"));
const a = process.argv.slice(2);
st.calls.push(a.join(" "));
const opt = (n) => a[a.indexOf(n) + 1];
let out = "";
if (a[0] === "api" && a[1] === "graphql") {
  if (st.failGraphql) {
    process.stderr.write("graphql down");
    fs.writeFileSync(file, JSON.stringify(st));
    process.exit(1);
  }
  const url = (a.find((x) => x.startsWith("url=")) ?? "").slice(4);
  const item = (st.items ?? []).find((i) => i.url === url);
  const project = st.projects[0];
  const node = item
    ? {
        project: { number: project.number, owner: { login: st.owner ?? "o" } },
        column: item.column ? { name: item.column } : null,
        gate: item.gate ? { date: item.gate } : null,
      }
    : null;
  out = JSON.stringify({ data: { resource: { projectItems: { nodes: node ? [node] : [] } } } });
  fs.writeFileSync(file, JSON.stringify(st));
  process.stdout.write(out);
  process.exit(0);
}
if (a[0] !== "project") process.exit(9);
switch (a[1]) {
  case "list": out = JSON.stringify({ projects: st.projects }); break;
  case "create": {
    const p = { number: st.projects.length + 7, title: opt("--title"), closed: false, fields: [] };
    st.projects.push(p); out = JSON.stringify({ number: p.number }); break;
  }
  case "field-list": {
    const p = st.projects.find((x) => String(x.number) === a[2]);
    out = JSON.stringify({ fields: p.fields }); break;
  }
  case "field-create": {
    const p = st.projects.find((x) => String(x.number) === a[2]);
    if (opt("--data-type") === "DATE") p.fields.push({ name: opt("--name"), type: "ProjectV2Field", dataType: "DATE" });
    else p.fields.push({ name: opt("--name"), type: "ProjectV2SingleSelectField", options: opt("--single-select-options").split(",").map((name) => ({ name })) });
    break;
  }
  case "link": break;
  case "view": out = JSON.stringify({ id: `PVT_${a[2]}` }); break;
  case "item-add": out = JSON.stringify({ id: "PVTI_1" }); break;
  case "item-edit": if (st.failDate && a.includes("--date")) { process.stderr.write("date write refused"); process.exit(1); } break;
  default: process.exit(9);
}
fs.writeFileSync(file, JSON.stringify(st));
process.stdout.write(out);
