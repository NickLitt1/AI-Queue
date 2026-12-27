#!/usr/bin/env node
// Reads an agent's output on stdin. Writes:
//   stdout            a readable, redacted log (what the Actions job log shows live)
//   --jsonl <file>    the full transcript, redacted, one event per line (uploaded as an artifact)
//   --result <file>   the final "result" event, redacted (read by bin/finish.mjs)
//   --log <file>      (stderr) the redacted lines, as they come
// --format says what the input is (an agent file's `output`, lib/agents.mjs):
//   claude-json       Claude Code stream-json (default)
//   grok-json         Grok Build streaming-messages-json: same events, tool results decoded first
//   text              anything else: every line is shown, and the last lines become the result
//   stderr            an agent's stderr: shown with a prefix, no result
// Never exits non-zero because of a bad line: the agent's own exit code decides the job.
import fs from "node:fs";
import readline from "node:readline";
import { formatEvent, guard, normalizeGrokEvent, redact, redactDeep, textRedactor, textResult } from "../lib/stream-format.mjs";

function arg(name) {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : undefined;
}

const jsonlPath = arg("--jsonl");
const resultPath = arg("--result");
const format = arg("--format") ?? "claude-json";
const maxResultLines = Number(arg("--max-result-lines") ?? 60);
const maxLineChars = Number(arg("--max-line-chars") ?? 300);
const jsonl = jsonlPath ? fs.createWriteStream(jsonlPath, { flags: "a" }) : null;

let lastResult = null;
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
if (format === "text" || format === "stderr") {
  await plainLines(format);
  process.exit(0);
}
for await (const line of rl) {
  if (!line.trim()) continue;
  let ev;
  try {
    ev = JSON.parse(line);
  } catch {
    // Not JSON (a stray print): show it guarded and keep it in the transcript as text.
    process.stdout.write("? " + redact(line) + "\n");
    jsonl?.write(JSON.stringify({ type: "raw", text: redact(line) }) + "\n");
    continue;
  }
  const clean = redactDeep(format === "grok-json" ? normalizeGrokEvent(ev) : ev);
  jsonl?.write(JSON.stringify(clean) + "\n");
  if (clean.type === "result") lastResult = clean;
  const text = formatEvent(clean, { maxResultLines, maxLineChars });
  if (text) process.stdout.write(text + "\n");
}
jsonl?.end();
if (resultPath && lastResult) fs.writeFileSync(resultPath, JSON.stringify(lastResult, null, 2));

async function plainLines(kind) {
  const started = Date.now();
  const clean = textRedactor();
  const log = arg("--log");
  const tail = [];
  for await (const raw of rl) {
    const line = clean(raw);
    if (line === null) continue;
    if (kind === "stderr") {
      process.stdout.write(`stderr│ ${line}\n`);
      // Written at once: finish.mjs may read it while a leftover process still holds stderr open.
      if (log) fs.appendFileSync(log, line + "\n");
      continue;
    }
    if (line.trim()) tail.push(line);
    if (tail.length > 200) tail.shift();
    jsonl?.write(JSON.stringify({ type: "text", text: line }) + "\n");
    process.stdout.write(guard(line) + "\n");
  }
  if (jsonl) await new Promise((done) => jsonl.end(done));
  if (kind === "text" && resultPath) fs.writeFileSync(resultPath, JSON.stringify(textResult(tail, Date.now() - started), null, 2));
}
