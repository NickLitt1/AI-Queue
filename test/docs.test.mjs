// The docs name everything a person can set, and the README every script (CONTRIBUTING.md).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const read = (f) => fs.readFileSync(path.join(root, f), "utf8");
const ls = (d) => fs.readdirSync(path.join(root, d)).map((f) => `${d}/${f}`);

test("the control repo's README has every variable and secret its workflows use", () => {
  const dir = "template/control-repo/.github/workflows";
  const used = new Set(ls(dir).flatMap((f) => [...read(f).matchAll(/\b(?:vars|secrets)\.([A-Z][A-Z0-9_]+)/g)].map((m) => m[1])));
  // Read by AI-Queue's own reusable workflows, from the caller's variables.
  for (const f of ls(".github/workflows")) for (const [, v] of read(f).matchAll(/\bvars\.(AIQ_[A-Z0-9_]+)/g)) used.add(v);
  assert.ok(used.size > 20, `found ${used.size}`);
  const readme = read("template/control-repo/README.md");
  assert.deepEqual([...used].filter((v) => !readme.includes(`\`${v}\``)), []);
});

test("the README's layout table has every script", () => {
  const readme = read("README.md");
  const files = ["bin", "lib", "runner"].flatMap(ls).filter((f) => /\.(mjs|sh)$/.test(f));
  assert.deepEqual(files.filter((f) => !readme.includes(`\`${f}\``)), []);
});

test("auto's token, queue and control-runner notes say what a person has to set", () => {
  const readme = read("template/control-repo/README.md");
  const control = readme.match(/\| `AIQ_CONTROL_LABELS` \| ([^|]+)/)[1];
  const bot = readme.match(/\| `AIQ_BOT_LOGIN` \| ([^|]+)/)[1];
  assert.match(control, /choose/);
  assert.match(bot, /auto/);
  assert.match(readme, /Pull requests: Read/);
  const arch = read("docs/architecture.md");
  assert.match(arch, /Pull requests: Read/);
  assert.match(arch, /review\.yml/);
  assert.match(arch, /reservations\.json/);
  assert.match(arch, /name of a skipped job/);
  assert.match(arch, /up to 100/);
  const setup = read("docs/runner-setup.md");
  assert.match(setup, /AIQ_BOARD_TOKEN/);
  assert.match(setup, /Pull requests: Read/);
  assert.match(setup, /Administration: Read/);
  assert.match(read("docs/agents.md"), /`auto` is reserved/);
});

test("links between the docs lead to a file and a heading that exist", () => {
  // GitHub's heading ids.
  const ids = (f) => [...read(f).matchAll(/^#+ (.+)$/gm)].map(([, h]) => h.toLowerCase().replace(/[^\p{L}\p{N} _-]/gu, "").replace(/ /g, "-"));
  const bad = [];
  for (const f of ["README.md", "CONTRIBUTING.md", ...ls("docs").filter((x) => x.endsWith(".md"))]) {
    for (const [, to] of read(f).matchAll(/\]\((?!https?:)([^)\s]+)\)/g)) {
      const [file, id] = to.split("#");
      const target = file ? path.join(path.dirname(f), file) : f;
      if (!fs.existsSync(path.join(root, target)) || (id && !ids(target).includes(id))) bad.push(`${f}: ${to}`);
    }
  }
  assert.deepEqual(bad, []);
});
