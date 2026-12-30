// The one comment a job leaves on its issue (or PR) when it finishes to Needs human, so the board
// card says what it needs without opening the control repo's run log.

/** Hidden marker; one comment per job id. */
export function needsHumanMarker(jobId) {
  return `<!-- aiq:needs-human job=${jobId} -->`;
}

/**
 * Comment body for a job that ended in Needs human.
 * @param {{jobId:string, why:string, line:string|null, runUrl:string, unpushed?:string}} x
 *   unpushed: branches with commits that never reached GitHub;
 *   line: the agent's RESULT: line (null when it gave none); why: finish's reason for the column.
 */
export function needsHumanComment({ jobId, why, line, runUrl, unpushed = "" }) {
  // Agent text goes in a fenced block, so a stray @mention or markup in it stays inert.
  const result = String(line ?? "(the agent gave no RESULT: line)").replace(/[\r\n]+/g, " ").slice(0, 600);
  const longest = Math.max(0, ...(result.match(/`+/g) ?? []).map((m) => m.length));
  const fence = "`".repeat(Math.max(3, longest + 1));
  return [
    `AI-Queue job \`${jobId}\` ended in **Needs human** (${String(why).replace(/[\r\n`]+/g, " ").slice(0, 200)}).`,
    "",
    `${fence}text`,
    result,
    fence,
    "",
    ...(unpushed ? [`Work that was not pushed: \`${String(unpushed).replace(/[\r\n`]+/g, " ").slice(0, 300)}\`. It is saved as \`work.bundle\` with the run's transcript.`, ""] : []),
    runUrl ? `Run: ${runUrl}` : "Run: (no run URL)",
    "",
    needsHumanMarker(jobId),
  ].join("\n");
}
