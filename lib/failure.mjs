// Known reasons a run ended without the agent's answer, from the CLI's own message in its place. The
// wording to look for is each agent's own (`failures` in its agent file, lib/agents.mjs).

const re = (src) => (src ? new RegExp(src, "i") : null);

/** "Claude is not logged in on this runner (<how to fix it>)". */
export const notLoggedIn = (def) => `${def.label} is not logged in on this runner${def.login?.fix ? ` (${def.login.fix})` : ""}`;

/**
 * @param {{agentExit:number, resultEvent:object|null, hasResultLine:boolean, def:object|null}} x
 *   def: the agent file. null (it couldn't be loaded) knows no causes.
 * @returns {string|null} why the run failed, when it's one of the known causes; else null.
 */
export function knownFailure({ agentExit, resultEvent, hasResultLine, def }) {
  if (!def) return null;
  // run-agent.sh's own login check, before the agent started.
  if (agentExit === 3 && !resultEvent) return def.login?.command ? notLoggedIn(def) : null;
  if (!resultEvent || hasResultLine) return null;
  // Words like "rate limit" in a run that went well are the agent talking about its work, unless this
  // CLI is known to report its own failures as a success.
  if (!resultEvent.is_error && !def.failures?.alsoOnSuccess) return null;
  const errors = (Array.isArray(resultEvent.errors) ? resultEvent.errors : []).filter(Boolean).join(" ").replace(/\s+/g, " ").trim();
  const text = `${resultEvent.result ?? ""} ${errors}`.trim();
  if (re(def.failures?.login)?.test(text)) return notLoggedIn(def);
  if (re(def.failures?.limit)?.test(text) || resultEvent.api_error_status === 429) {
    const epoch = text.match(/limit reached\|(\d{9,})/)?.[1];
    const resets = epoch
      ? `resets ${new Date(Number(epoch) * 1000).toISOString().replace(/:\d\d\.\d+Z$/, "Z")}`
      : text.match(/resets?\s+([^\n.·|]{1,40})/i)?.[0]?.trim();
    return `${def.label} usage limit reached${resets ? ` (${resets})` : errors ? ` (${errors.slice(-160)})` : ""}; the job did not finish`;
  }
  // The end of the message: a text agent's stderr has the error last.
  return errors ? `${def.label}: ${errors.slice(-200)}` : null;
}
