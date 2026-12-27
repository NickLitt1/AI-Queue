import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const read = (f) => fs.readFileSync(path.join(root, f), "utf8");
const guide = read("docs/setup-with-ai.md");

test("the setup guide only names scripts, options, workflows and docs that exist", () => {
  // Commands in code blocks and inline code; a trailing backslash continues the line.
  const code = [...guide.matchAll(/```sh\n([\s\S]*?)```|`([^`\n]+)`/g)].map((m) => m[1] ?? m[2]).join("\n").replace(/\\\n\s*/g, " ");
  let options = 0;
  for (const line of code.split("\n")) {
    const script = line.match(/(?:^|\s)((?:bin|runner)\/[a-z-]+\.(?:sh|mjs))/)?.[1];
    if (script) {
      const src = read(script);
      for (const [, opt] of line.matchAll(/\s(--[a-z-]+)/g)) {
        options++;
        assert.ok(new RegExp(`^\\s*(?:.*\\|)?${opt}\\)`, "m").test(src), `${script} has no ${opt}`);
      }
    }
    const wf = line.match(/gh workflow run (\S+\.yml)/)?.[1];
    if (wf) {
      // Without it, a Grok or Codex setup would send its first real job to Claude's runners.
      if (wf !== "watch.yml") assert.match(line, / -f agent=/, line);
      const src = read(`template/control-repo/.github/workflows/${wf}`);
      for (const [, input] of line.matchAll(/-f ([a-z_]+)=/g)) assert.match(src, new RegExp(`\\n {6}${input}:\\n`), `${wf} has no input ${input}`);
    }
  }
  assert.ok(options >= 10, `found ${options} options to check`);
  for (const [, link] of guide.matchAll(/\]\(([^)#]+)\)/g)) assert.ok(fs.existsSync(path.join(root, "docs", link)), link);
});

test("the README prompt points at the guide", () => {
  assert.match(read("README.md"), /```text\n[^`]*docs\/setup-with-ai\.md/);
});
