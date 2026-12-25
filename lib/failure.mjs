// Known reasons a run ended without the agent's answer, from the CLI's own message in its place.

const AUTH = /Failed to authenticate|claude auth login|setup-token|OAuth token has expired|Invalid API key/i;
// The CLI's usage-limit messages ("Claude AI usage limit reached|<epoch>", "5-hour limit reached ∙
// resets 3pm", "You've hit your limit · resets …", "Weekly limit reached"), and an API 429.
const LIMIT = /usage limit reached|hit your (?:usage )?limit|(?:5-hour|session|weekly|opus) limit reached|rate_limit_error|\b429\b/i;

export const NOT_LOGGED_IN = "Claude is not logged in on this runner (claude setup-token → ~/.config/ai-queue/runner.env)";

export const GROK_NOT_LOGGED_IN = "Grok is not logged in on this runner (grok login --device-code, or XAI_API_KEY in ~/.config/ai-queue/runner.env)";

// Grok Build puts a failed run's messages in `errors`. Its usage-limit wording isn't documented, so
// the match is loose, and only ever made on a run that failed.
const GROK_AUTH = /not signed in|grok login|XAI_API_KEY|invalid api key|\b401\b/i;
const GROK_LIMIT = /(?:usage|rate|weekly|monthly) limit|too many requests|out of credits|\b429\b/i;

/** Does run-agent.sh start Grok Build (not Claude) for this model? Keep in step with its `case`. */
export const isGrok = (model) => /^grok(-|$)/.test(model ?? "");

function grokFailure(resultEvent) {
  if (!resultEvent?.is_error) return null;
  const text = [resultEvent.result, ...(Array.isArray(resultEvent.errors) ? resultEvent.errors : [])]
    .filter(Boolean).join(" ").replace(/\s+/g, " ").trim();
  if (GROK_AUTH.test(text)) return GROK_NOT_LOGGED_IN;
  if (GROK_LIMIT.test(text)) return `Grok usage limit reached; the job did not finish (${text.slice(0, 160)})`;
  return text ? `Grok: ${text.slice(0, 200)}` : null;
}

/**
 * @param {{agentExit:number, resultEvent:object|null, hasResultLine:boolean, model?:string}} x
 * @returns {string|null} why the run failed, when it's one of the known causes; else null.
 */
export function knownFailure({ agentExit, resultEvent, hasResultLine, model }) {
  if (isGrok(model)) return grokFailure(resultEvent);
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
