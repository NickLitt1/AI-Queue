#!/usr/bin/env node
// Reads Claude Code stream-json (or Grok Build streaming-messages-json) on stdin. Writes:
//   stdout            a readable, redacted log (what the Actions job log shows live)
//   --jsonl <file>    the full transcript, redacted, one event per line (uploaded as an artifact)
//   --cli grok        the stream is Grok Build's: decode its tool results so they can be redacted
//   --result <file>   the final "result" event, redacted (read by bin/finish.mjs)
// Never exits non-zero because of a bad line: the agent's own exit code decides the job.
import fs from "node:fs";
import readline from "node:readline";
import { formatEvent, normalizeGrokEvent, redact, redactDeep } from "../lib/stream-format.mjs";

function arg(name) {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : undefined;
}

const jsonlPath = arg("--jsonl");
const resultPath = arg("--result");
const grok = arg("--cli") === "grok";
const maxResultLines = Number(arg("--max-result-lines") ?? 60);
const maxLineChars = Number(arg("--max-line-chars") ?? 300);
const jsonl = jsonlPath ? fs.createWriteStream(jsonlPath, { flags: "a" }) : null;

let lastResult = null;
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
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
  const clean = redactDeep(grok ? normalizeGrokEvent(ev) : ev);
  jsonl?.write(JSON.stringify(clean) + "\n");
  if (clean.type === "result") lastResult = clean;
  const text = formatEvent(clean, { maxResultLines, maxLineChars });
  if (text) process.stdout.write(text + "\n");
}
jsonl?.end();
if (resultPath && lastResult) fs.writeFileSync(resultPath, JSON.stringify(lastResult, null, 2));
