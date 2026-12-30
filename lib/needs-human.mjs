// The one comment a job leaves on its issue (or PR) when it finishes to Needs human, or leaves commits
// that were not pushed, so people know without opening the control repo's run log.

/** Hidden marker; one comment per job id. */
export function needsHumanMarker(jobId) {
  return `<!-- aiq:needs-human job=${jobId} -->`;
}

/** Hidden marker for unpushed work; one comment per job id, run and attempt (a re-run keeps the run id). */
export function unpushedMarker(jobId, runId = "", attempt = "1") {
  return `<!-- aiq:unpushed job=${jobId} run=${runId} attempt=${attempt} -->`;
}

// What the comment says about the bundle, by finish.mjs's `saved`. No runner paths: the issue may be public.
const SAVED = {
  artifact: "It is saved as `work.bundle` with the run's transcript (on the runner if that upload fails; the run summary says where).",
  runner: "It may hold a secret, so it was not uploaded: `work.bundle` is on the runner, and the run summary says where.",
  failed: "**Saving it failed.** It is only in the runner's checkout: get it from there before it is removed.",
};

/**
 * Comment body for a job that ended in Needs human, or left unpushed work.
 * @param {{jobId:string, why:string, line:string|null, runUrl:string, unpushed?:string, saved?:string,
 *   status?:string, runId?:string, attempt?:string}} x
 *   unpushed: branches with commits that never reached GitHub; saved: artifact, runner or failed;
 *   line: the agent's RESULT: line (null when it gave none); why: finish's reason for the column.
 */
export function needsHumanComment({ jobId, why, line, runUrl, unpushed = "", saved = "artifact", status = "Needs human", runId = "", attempt = "1" }) {
  const needsHuman = status === "Needs human";
  // Agent text goes in a fenced block, so a stray @mention or markup in it stays inert.
  const result = String(line ?? "(the agent gave no RESULT: line)").replace(/[\r\n]+/g, " ").slice(0, 600);
  const longest = Math.max(0, ...(result.match(/`+/g) ?? []).map((m) => m.length));
  const fence = "`".repeat(Math.max(3, longest + 1));
  return [
    `AI-Queue job \`${jobId}\` ended in **${status}** (${String(why).replace(/[\r\n`]+/g, " ").slice(0, 200)})${needsHuman ? "" : " and left work that was not pushed"}.`,
    "",
    `${fence}text`,
    result,
    fence,
    "",
    ...(unpushed ? [`Work that was not pushed: \`${String(unpushed).replace(/[\r\n`]+/g, " ").slice(0, 300)}\`. ${SAVED[saved] ?? SAVED.failed}`, ""] : []),
    runUrl ? `Run: ${runUrl}` : "Run: (no run URL)",
    "",
    ...(needsHuman ? [needsHumanMarker(jobId)] : []),
    ...(unpushed ? [unpushedMarker(jobId, runId, attempt)] : []),
  ].join("\n");
}
