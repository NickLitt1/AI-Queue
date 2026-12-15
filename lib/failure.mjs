// Known reasons a run ended without the agent's answer, from the CLI's own message in its place.

const AUTH = /Failed to authenticate|claude auth login|setup-token|OAuth token has expired|Invalid API key/i;
// The CLI's usage-limit messages ("Claude AI usage limit reached|<epoch>", "5-hour limit reached ∙
// resets 3pm", "You've hit your limit · resets …", "Weekly limit reached"), and an API 429.
const LIMIT = /usage limit reached|hit your (?:usage )?limit|(?:5-hour|session|weekly|opus) limit reached|rate_limit_error|\b429\b/i;

export const NOT_LOGGED_IN = "Claude is not logged in on this runner (claude setup-token → ~/.config/ai-queue/runner.env)";

/**
 * @param {{agentExit:number, resultEvent:object|null, hasResultLine:boolean}} x
 * @returns {string|null} why the run failed, when it's one of the known causes; else null.
 */
export function knownFailure({ agentExit, resultEvent, hasResultLine }) {
  if (agentExit === 3 && !resultEvent) return NOT_LOGGED_IN;
  if (!resultEvent || hasResultLine) return null;
  const text = String(resultEvent.result ?? "");
  if (AUTH.test(text)) return NOT_LOGGED_IN;
  if (LIMIT.test(text) || resultEvent.api_error_status === 429) {
    const epoch = text.match(/limit reached\|(\d{9,})/)?.[1];
    const resets = epoch
      ? `resets ${new Date(Number(epoch) * 1000).toISOString().replace(/:\d\d\.\d+Z$/, "Z")}`
      : text.match(/resets?\s+([^\n.·|]{1,40})/i)?.[0]?.trim();
    return `Claude usage limit reached${resets ? ` (${resets})` : ""}; the job did not finish`;
  }
  return null;
}
