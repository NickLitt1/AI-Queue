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
  if (a.includes("--input")) {
    out = JSON.stringify(graphql(JSON.parse(fs.readFileSync(0, "utf8"))));
    fs.writeFileSync(file, JSON.stringify(st));
    process.stdout.write(out);
    process.exit(0);
  }
  // GitHub's own rule: a project's owner is an interface without `login`; ask per type.
  if (/owner\s*\{\s*login/.test(a.join(" "))) {
    process.stderr.write("gh: Field 'login' doesn't exist on type 'ProjectV2Owner'");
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

// `gh api graphql --input -` for setup-board's Agent options. Projects get ids on first use:
// PVT_<n>, F_<field name>, O_<k> for options; items are { id, values: { <field name>: optionId } }.
// Every request is kept in st.graphql. updateProjectV2Field behaves like GitHub's: options sent with
// their id keep it, the rest get new ids, and items on an option that's gone lose their value.
// st.changeAfterUpdate ({ itemId: optionName | null }) then changes values, to test the rollback.
function graphql({ query, variables: v }) {
  (st.graphql ??= []).push({ query, variables: v });
  st.nextId ??= 100;
  for (const p of st.projects) {
    p.id ??= `PVT_${p.number}`;
    p.items ??= [];
    for (const f of p.fields) {
      f.id ??= `F_${f.name}`;
      for (const o of f.options ?? []) { o.id ??= `O_${st.nextId++}`; o.color ??= "GRAY"; o.description ??= ""; }
    }
  }
  const fieldById = (id) => { for (const p of st.projects) for (const f of p.fields) if (f.id === id) return [p, f]; return []; };
  if (query.includes("updateProjectV2Field(")) {
    const [p, f] = fieldById(v.input.fieldId);
    f.options = v.input.singleSelectOptions.map((o) => ({ ...o, id: o.id ?? `O_${st.nextId++}` }));
    const ids = new Set(f.options.map((o) => o.id));
    for (const it of p.items) if (it.values?.[f.name] && !ids.has(it.values[f.name])) delete it.values[f.name];
    for (const [itemId, name] of Object.entries(st.changeAfterUpdate ?? {})) {
      const it = p.items.find((x) => x.id === itemId);
      if (name === null) delete it.values[f.name];
      else (it.values ??= {})[f.name] = f.options.find((o) => o.name === name).id;
    }
    return { data: { updateProjectV2Field: { projectV2Field: { id: f.id } } } };
  }
  if (query.includes("updateProjectV2ItemFieldValue(") || query.includes("clearProjectV2ItemFieldValue(")) {
    const [p, f] = fieldById(v.input.fieldId);
    const it = p.items.find((x) => x.id === v.input.itemId);
    it.values ??= {};
    if (query.includes("clear")) delete it.values[f.name];
    else it.values[f.name] = v.input.value.singleSelectOptionId;
    return { data: { x: { projectV2Item: { id: it.id } } } };
  }
  const p = st.projects.find((x) => x.number === v.n);
  if (!p) return { data: { repositoryOwner: null } };
  const f = p.fields.find((x) => x.name === v.f);
  if (query.includes("items(")) {
    const start = v.after ? Number(v.after) : 0;
    const page = p.items.slice(start, start + 100);
    const nodes = page.map((it) => {
      const o = f?.options?.find((x) => x.id === it.values?.[v.f]);
      return { id: it.id, fieldValueByName: o ? { name: o.name, optionId: o.id } : null };
    });
    const end = start + page.length;
    return { data: { repositoryOwner: { projectV2: { items: { pageInfo: { hasNextPage: end < p.items.length, endCursor: String(end) }, nodes } } } } };
  }
  return { data: { repositoryOwner: { projectV2: { id: p.id, field: f ? { id: f.id, name: f.name, options: f.options } : null } } } };
}
