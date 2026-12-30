#!/usr/bin/env node
// Reads the agent's exit code and result.json, decides the board column, writes the job summary
// and step outputs.
//
//   finish.mjs --exit <code> --result <result.json> [--outcome <job step outcome>] [--agent <name>] [--stderr <stderr.log>]
//              [--setup-error <why the agent never started>] [--unpushed <unpushed.txt from keep-unpushed.sh>]
//              [--repo owner/name --issue N | --pr N --job-id ID --run-url URL]
//
// With --repo and an issue or PR, a run that ends in Needs human, or left unpushed commits, posts one
// comment there (the job
// id, the RESULT line, the run link), so the board card explains itself. Idempotent per job id via a
// hidden marker. Uses gh (GH_TOKEN if set, else the host login), like track-pr.mjs; a failed
// comment is a warning here, and output comment_failed=true makes the workflow's last step fail the run.
// Outputs (to $GITHUB_OUTPUT): status, verdict, session_id, reason, gated_until (the date a
// `gated-until=` token set for a Time gated run, else empty; the board's final-column step writes it
// to the Gated until field, since only the board steps get a token that reaches the board).
// AIQ_HUMAN_CATEGORIES (comma list, default: any) names the needs-human= categories that are a person step;
// another tag goes to Blocked.
// A gated-until date must be after today in $AIQ_TZ (default UTC).
// Summary (to $GITHUB_STEP_SUMMARY): a short table plus the agent's final message.
import fs from "node:fs";
import path from "node:path";
import { loadAgent } from "../lib/agents.mjs";
import { knownFailure } from "../lib/failure.mjs";
import { needsHumanComment, needsHumanMarker, unpushedMarker } from "../lib/needs-human.mjs";
import { applyExit, decideStatus, fmtDuration, parseHumanCategories, today } from "../lib/stream-format.mjs";
import { ghFailure, runGh } from "../lib/gh-run.mjs";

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

let stderrTail = "";
try {
  stderrTail = fs.readFileSync(arg("--stderr"), "utf8").trim().split("\n").slice(-20).join("\n");
} catch {
  /* none kept */
}
resultEvent = applyExit(resultEvent, agentExit, stderrTail);
let def = null;
try {
  def = loadAgent(arg("--agent") || "claude", process.env.AIQ_AGENTS_DIR || undefined);
} catch {
  /* a bad agent file already failed the run; --setup-error says so */
}

let decision = decideStatus({ agentExit, resultEvent, today: today(Date.now(), process.env.AIQ_TZ),
  humanCategories: parseHumanCategories(process.env.AIQ_HUMAN_CATEGORIES) });
if (outcome === "cancelled") decision = { status: "Failed", why: "run cancelled" };
// A failure with a known cause (no login, usage limit) says so instead of "no result event".
const known = knownFailure({ agentExit, resultEvent, hasResultLine: Boolean(decision.result), def });
if (known) decision = { status: "Failed", why: known };
// Only for a run that never started: one with a result did, whatever the step outputs say.
if (arg("--setup-error") && !resultEvent) decision = { status: "Failed", why: arg("--setup-error") };

const r = decision.result;
let unpushed = "";
try {
  unpushed = fs.readFileSync(arg("--unpushed"), "utf8").trim().split("\n").filter(Boolean)
    .map((l) => l.split(" ")).map(([name, , n]) => `${name} (${n} commit${n === "1" ? "" : "s"})`).join(", ");
} catch {
  /* nothing unpushed */
}
// Where keep-unpushed.sh put the commits, from the file it writes next to unpushed.txt.
let saved = "failed", savedIn = "";
if (unpushed) {
  try {
    const state = fs.readFileSync(path.join(path.dirname(arg("--unpushed")), "unpushed-state"), "utf8").trim();
    [, saved, savedIn = ""] = state.match(/^(artifact|runner|failed)(?: (.*))?$/) ?? [null, "failed"];
  } catch {
    /* it died before it could say */
  }
}
const savedNote = {
  artifact: "saved with the transcript",
  runner: `not uploaded (they may hold a secret): work.bundle is on runner \`${process.env.RUNNER_NAME || "?"}\`, in \`${savedIn}\``,
  failed: "**saving them failed**: they are only in the runner's checkout",
}[saved];
const outputs = {
  status: decision.status,
  verdict: r?.verdict ?? "",
  reason: (r?.reason ?? decision.why).replace(/[\r\n]+/g, " ").slice(0, 300),
  session_id: resultEvent?.session_id ?? "",
  gated_until: decision.status === "Time gated" ? decision.gatedUntil ?? "" : "",
};
if (process.env.GITHUB_OUTPUT) {
  fs.appendFileSync(
    process.env.GITHUB_OUTPUT,
    Object.entries(outputs).map(([k, v]) => `${k}=${v}`).join("\n") + "\n",
  );
}

const rows = [
  ["Board", decision.status],
  ["Agent", def?.label ?? "—"],
  ["Why", decision.why],
  ...(outputs.gated_until ? [["Gated until", outputs.gated_until]] : []),
  ["Result", r?.line ?? "—"],
  ...(unpushed ? [["Not pushed", `${unpushed}; ${savedNote}`]] : []),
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
md += `\nFull transcript: the \`transcript\` artifact of this run (redacted), unless a note below says it is on the runner.\n`;
if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, md);
console.log(`finish: ${decision.status} (${decision.why})`);

// Unpushed work needs a person however the run ended: the bundle expires with the artifact.
if (decision.status === "Needs human" || unpushed) commentNeedsHuman();

function commentNeedsHuman() {
  const repo = arg("--repo");
  if (!repo) return;
  const number = arg("--issue") || arg("--pr");
  const runUrl = arg("--run-url") ?? "";
  const runId = runUrl.match(/\/runs\/(\d+)/)?.[1];
  const jobId = arg("--job-id") || (runId ? `run-${runId}` : "");
  try {
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) throw new Error("--repo must be owner/name");
    if (!/^\d+$/.test(number ?? "")) throw new Error("--issue or --pr must be a number");
    if (!/^[A-Za-z0-9._-]{1,100}$/.test(jobId)) throw new Error("no usable --job-id or --run-url");
    if (runUrl && !/^https:\/\/[^\s]+$/.test(runUrl)) throw new Error("--run-url must be an https URL");
    const path = `repos/${repo}/issues/${number}/comments`;
    // Unpushed work is per attempt: a re-run of the same job may leave its own.
    const attempt = process.env.GITHUB_RUN_ATTEMPT || "1";
    const marker = unpushed ? unpushedMarker(jobId, runId, attempt) : needsHumanMarker(jobId);
    const seen = gh(["api", path, "--paginate", "--jq", `.[] | select(.body | contains(${JSON.stringify(marker)})) | .id`]);
    if (seen.trim()) {
      console.log(`finish: ${repo}#${number} already explains job ${jobId}`);
      return;
    }
    const body = needsHumanComment({ jobId, why: decision.why, line: r?.line ?? null, runUrl, unpushed, saved,
      status: decision.status, runId, attempt });
    gh(["api", "-X", "POST", path, "-f", `body=${body}`, "--silent"]);
    console.log(`finish: explained ${decision.status} on ${repo}#${number}`);
  } catch (e) {
    console.log(`::warning title=Needs-human comment failed::${String(e.message).replace(/\r?\n/g, " ")}`);
    if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, "comment_failed=true\n");
  }
}

function gh(args) {
  const res = runGh(["gh"], args);
  if (res.status !== 0) throw new Error(ghFailure(res, `gh ${args.slice(0, 2).join(" ")}`));
  return res.stdout;
}
