#!/usr/bin/env node
// Reads the agent's exit code and result.json, decides the board column, writes the job summary
// and step outputs.
//
//   finish.mjs --exit <code> --result <result.json> [--outcome <job step outcome>]
//
// Outputs (to $GITHUB_OUTPUT): status, verdict, session_id, reason.
// Summary (to $GITHUB_STEP_SUMMARY): a short table plus the agent's final message.
import fs from "node:fs";
import { decideStatus, fmtDuration } from "../lib/stream-format.mjs";

function arg(name) {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : undefined;
}

const agentExit = Number(arg("--exit") ?? "1");
const outcome = arg("--outcome") ?? "";
let resultEvent = null;
try {
  resultEvent = JSON.parse(fs.readFileSync(arg("--result"), "utf8"));
} catch {
  /* no result: the agent died, timed out or was cancelled */
}

let decision = decideStatus({ agentExit, resultEvent });
if (outcome === "cancelled") decision = { status: "Failed", why: "run cancelled" };
// run-agent exits 3 when the host has no Claude login; a login that dies mid-run shows up as the
// CLI's own message in place of the agent's answer.
const AUTH = /Failed to authenticate|claude auth login|setup-token|OAuth token has expired|Invalid API key/i;
if ((agentExit === 3 && !resultEvent) || (resultEvent && !decision.result && AUTH.test(String(resultEvent.result ?? "")))) {
  decision = { status: "Failed", why: "Claude is not logged in on this runner (claude setup-token → ~/.config/ai-queue/runner.env)" };
}

const r = decision.result;
const outputs = {
  status: decision.status,
  verdict: r?.verdict ?? "",
  reason: (r?.reason ?? decision.why).replace(/[\r\n]+/g, " ").slice(0, 300),
  session_id: resultEvent?.session_id ?? "",
};
if (process.env.GITHUB_OUTPUT) {
  fs.appendFileSync(
    process.env.GITHUB_OUTPUT,
    Object.entries(outputs).map(([k, v]) => `${k}=${v}`).join("\n") + "\n",
  );
}

const rows = [
  ["Board", decision.status],
  ["Why", decision.why],
  ["Result", r?.line ?? "—"],
  ["Turns", resultEvent?.num_turns ?? "—"],
  ["Duration", resultEvent ? fmtDuration(resultEvent.duration_ms) : "—"],
  ["Cost (API-equivalent)", resultEvent?.total_cost_usd != null ? `$${Number(resultEvent.total_cost_usd).toFixed(2)}` : "—"],
  ["Session", outputs.session_id ? `\`${outputs.session_id}\`` : "—"],
  ["Agent exit", String(agentExit)],
];
const esc = (s) => String(s).replace(/\|/g, "\\|").replace(/\n/g, " ");
let md = `## Agent run: ${decision.status}\n\n| | |\n|---|---|\n`;
md += rows.map(([k, v]) => `| ${k} | ${esc(v)} |`).join("\n") + "\n";
if (resultEvent?.result) {
  const last = String(resultEvent.result).slice(-6000);
  md += `\n### Final message\n\n\`\`\`\`text\n${last.replace(/````/g, "``​``")}\n\`\`\`\`\n`;
}
md += `\nFull transcript: the \`transcript\` artifact of this run (redacted stream-json).\n`;
if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, md);
console.log(`finish: ${decision.status} (${decision.why})`);
