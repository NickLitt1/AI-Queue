// Turns an agent's output (Claude Code `stream-json`, Grok Build `streaming-messages-json`, or plain
// text) into a readable Actions log, redacts secrets, and pulls the job's RESULT line out of the final event.
// Pure functions only: bin/format-stream.mjs does the I/O.

// Terminal escape sequences: colours and cursor moves (CSI), titles and links (OSC), other escapes.
const ESCAPES = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;
const CONTROLS = /[\x00-\x08\x0b-\x1f\x7f]/g;

const REDACTIONS = [
  // GitHub tokens: classic, fine-grained, app installation, OAuth, refresh
  [/\b(gh[pousr]_[A-Za-z0-9]{20,})\b/g, "[REDACTED:github-token]"],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, "[REDACTED:github-token]"],
  // Anthropic / OpenAI / xAI style API keys
  [/\bsk-ant-[A-Za-z0-9_-]{20,}\b/g, "[REDACTED:api-key]"],
  [/\bsk-[A-Za-z0-9_-]{32,}\b/g, "[REDACTED:api-key]"],
  [/\bxai-[A-Za-z0-9]{32,}\b/g, "[REDACTED:api-key]"],
  // Slack tokens
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g, "[REDACTED:slack-token]"],
  // AWS access key ids
  [/\bAKIA[0-9A-Z]{16}\b/g, "[REDACTED:aws-key]"],
  // Bearer headers
  [/\b(Bearer)\s+[A-Za-z0-9._~+/=-]{20,}/gi, "$1 [REDACTED]"],
  // Credentials inside URLs: scheme://user:password@host -> keep scheme, user and host
  [/\b([a-z][a-z0-9+.-]*:\/\/[^\s:/@]+):[^\s@/]+@/gi, "$1:[REDACTED]@"],
  // PEM private keys
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, "[REDACTED:private-key]"],
];

/** Masks known secret shapes. A backstop, not permission to print secrets. */
export function redact(text) {
  if (typeof text !== "string" || text === "") return text;
  // Escapes go first: the "m" that ends a colour code touches the token after it, and hides it from
  // the word-boundary patterns.
  let out = text.includes("\x1b") ? text.replace(ESCAPES, "") : text;
  for (const [re, rep] of REDACTIONS) out = out.replace(re, rep);
  return out;
}

/** Would redact() mask anything in this text? */
export function hasSecret(text) {
  const plain = String(text).replace(ESCAPES, "");
  // search() ignores a global pattern's lastIndex, which test() would carry between calls.
  return REDACTIONS.some(([re]) => plain.search(re) >= 0);
}

/** Deep-redacts every string in a JSON value. */
export function redactDeep(value) {
  if (typeof value === "string") return redact(value);
  if (Array.isArray(value)) return value.map(redactDeep);
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = redactDeep(v);
    return out;
  }
  return value;
}

/**
 * Redacts plain text one line at a time: returns a function from a raw line to a clean one, or null
 * for a line to drop. A private key spans lines, so everything inside one is dropped.
 */
export function textRedactor() {
  let inKey = false;
  return (raw) => {
    const line = String(raw).replace(ESCAPES, "").replace(CONTROLS, "");
    if (inKey) {
      const end = line.match(/-----END [A-Z ]*PRIVATE KEY-----(.*)$/);
      if (!end) return null;
      inKey = false;
      return end[1].trim() ? redact(end[1]) : null;
    }
    const out = redact(line);
    const begin = out.search(/-----BEGIN [A-Z ]*PRIVATE KEY-----/);
    if (begin < 0) return out;
    inKey = true;
    return out.slice(0, begin) + "[REDACTED:private-key]";
  };
}

/** How near the end of plain-text output the RESULT: line must be. Earlier ones can be quotes. */
const TEXT_RESULT_LINES = 20;

/** The "result" event for an agent that only prints text: its last non-empty lines. */
export function textResult(lines, durationMs) {
  return { type: "result", subtype: "success", is_error: false, format: "text", result: lines.slice(-TEXT_RESULT_LINES).join("\n"), duration_ms: durationMs };
}

/** A text run says nothing about success itself, so its exit code decides; `stderr` = its last lines. */
export function applyExit(ev, agentExit, stderr = "") {
  if (ev?.format !== "text" || agentExit === 0) return ev;
  return { ...ev, is_error: true, subtype: `exit code ${agentExit}`, errors: [stderr.trim() || ev.result].filter(Boolean) };
}

const isBytes = (v) => Array.isArray(v) && v.length > 0 && v.every((n) => Number.isInteger(n) && n >= 0 && n <= 255);
function decodeBytes(v) {
  if (isBytes(v)) return Buffer.from(v).toString("utf8");
  if (Array.isArray(v)) return v.map(decodeBytes);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, decodeBytes(x)]));
  return v;
}

/**
 * Grok Build's tool results are JSON text, with a command's output as an array of byte values, which
 * redact() can't read. Decodes the bytes and redacts inside the parsed value: in the JSON text a token
 * after a newline follows the "n" of "\\n", which hides it from the word-boundary patterns.
 */
export function normalizeGrokEvent(ev) {
  if (ev?.type !== "user" || !Array.isArray(ev.message?.content)) return ev;
  const content = ev.message.content.map((b) => {
    if (b?.type !== "tool_result" || typeof b.content !== "string") return b;
    let r;
    try {
      r = JSON.parse(b.content);
    } catch {
      return b;
    }
    if (!r || typeof r !== "object") return b;
    r = redactDeep(decodeBytes(r));
    const text =
      r.output_for_prompt ?? r.FileContent?.content ?? r.Content?.content ??
      r.EditsApplied?.tool_output_for_prompt_concise ?? r.EditsApplied?.tool_output_for_prompt;
    return { ...b, content: typeof text === "string" ? text : JSON.stringify(r) };
  });
  return { ...ev, message: { ...ev.message, content } };
}

// The Actions runner treats a line starting with "::" as a workflow command
// (::add-mask::, ::stop-commands::, ...). Agent and tool output is untrusted, so every
// line we print from it gets a non-space prefix and can never start with "::".
const GUTTER = "│ ";
export function guard(text, prefix = GUTTER) {
  return String(text)
    .split("\n")
    .map((l) => prefix + l)
    .join("\n");
}

/** Cuts a line to max chars, appending a marker with the number of chars dropped. */
function cutLine(l, max) {
  if (!(max > 0) || l.length <= max) return l;
  return l.slice(0, max) + `… (+${l.length - max} chars)`;
}

function oneLine(s, max = 200) {
  const t = String(s ?? "").replace(/\s+/g, " ").trim();
  return t.length > max ? t.slice(0, max - 1) + "…" : t;
}

/** Short description of a tool call for the log header line. */
export function describeToolUse(block) {
  const name = block.name || "tool";
  const i = block.input || {};
  const arg =
    i.command ??
    i.file_path ??
    i.target_file ??
    i.target_directory ??
    i.path ??
    i.pattern ??
    i.url ??
    i.query ??
    i.description ??
    i.prompt ??
    (Object.keys(i).length ? JSON.stringify(i) : "");
  return `${name}${arg ? ": " + oneLine(arg) : ""}`;
}

function toolResultText(block) {
  const c = block.content;
  if (typeof c === "string") return c;
  if (Array.isArray(c)) {
    return c
      .map((p) => (p?.type === "text" ? p.text : p?.type ? `[${p.type}]` : ""))
      .filter(Boolean)
      .join("\n");
  }
  return c == null ? "" : JSON.stringify(c);
}

/**
 * Formats one stream-json event into log lines (a string, possibly empty).
 * opts.maxResultLines caps how much of each tool result is shown (the artifact has it all).
 * opts.maxLineChars cuts each printed result line to that width (default 300; 0 disables).
 */
export function formatEvent(ev, opts = {}) {
  const maxLines = opts.maxResultLines ?? 60;
  const maxChars = opts.maxLineChars ?? 300;
  const out = [];
  switch (ev?.type) {
    case "system":
      if (ev.subtype === "init") {
        out.push(`=== session ${ev.session_id ?? "?"} · model ${ev.model ?? "?"} · cwd ${ev.cwd ?? "?"}`);
      }
      break;
    case "assistant":
      for (const b of ev.message?.content ?? []) {
        if (b.type === "text" && b.text?.trim()) out.push(guard(redact(b.text.trim()), "│ "));
        else if (b.type === "tool_use") out.push(guard(redact(describeToolUse(b)), "▶ "));
        else if (b.type === "thinking") {
          /* not shown */
        }
      }
      break;
    case "user":
      for (const b of ev.message?.content ?? []) {
        if (b.type !== "tool_result") continue;
        const text = redact(toolResultText(b));
        const lines = text.split("\n");
        const shown = lines.slice(0, maxLines).map((l) => cutLine(l, maxChars));
        const more = lines.length - shown.length;
        // Non-space gutters on purpose: see guard().
        const gutter = b.is_error ? "✗ " : "┆ ";
        if (text.trim() === "") out.push(`${gutter}(no output)`);
        else {
          out.push(guard(shown.join("\n"), gutter));
          if (more > 0) out.push(`${gutter}… ${more} more line(s) in the transcript artifact`);
        }
      }
      break;
    case "rate_limit_event": {
      const s = ev.rate_limit_info?.status;
      if (s && s !== "allowed") out.push(`!!! rate limit: ${oneLine(JSON.stringify(ev.rate_limit_info))}`);
      break;
    }
    case "result":
      out.push(
        `=== ${ev.subtype ?? "result"} · ${Number.isFinite(ev.num_turns) ? plural(ev.num_turns, "turn") : "? turns"} · ${fmtDuration(ev.duration_ms)}` +
          (ev.total_cost_usd != null ? ` · $${Number(ev.total_cost_usd).toFixed(2)}` : ""),
      );
      break;
    default:
      break;
  }
  return out.join("\n");
}

/** "1 turn", "3 turns". */
export function plural(n, word) {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

export function fmtDuration(ms) {
  if (!Number.isFinite(ms)) return "?";
  const s = Math.round(ms / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return h ? `${h}h${String(m).padStart(2, "0")}m` : m ? `${m}m${String(s % 60).padStart(2, "0")}s` : `${s}s`;
}

const RESULT_RE = /^\s*\**\s*RESULT:\s*(PASS|FAIL|PARTIAL|BLOCKED|PARKED)\b\s*(.*)$/i;
const NEEDS_HUMAN_RE = /\bneeds-(?:human|nick)=([a-z-]+)/i;
const GATED_UNTIL_RE = /\bgated-until=(\d{4}-\d{2}-\d{2})(?![\d-])/i;

/** Finds the last `RESULT: <VERDICT> <reason>` line in the agent's final text. */
export function parseResultLine(text) {
  if (typeof text !== "string") return null;
  let found = null;
  for (const line of text.split("\n")) {
    const m = line.match(RESULT_RE);
    if (m) found = { verdict: m[1].toUpperCase(), reason: m[2].replace(/\**\s*$/, "").trim(), line: line.trim() };
  }
  if (found) {
    const nh = found.line.match(NEEDS_HUMAN_RE);
    found.needsHuman = nh ? nh[1].toLowerCase() : null;
    const gu = found.line.match(GATED_UNTIL_RE);
    found.gatedUntil = gu ? gu[1] : null;
  }
  return found;
}

/** Is "YYYY-MM-DD" a real calendar date (no 2027-02-30)? */
export function isCalendarDate(s) {
  if (typeof s !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

/** Today as "YYYY-MM-DD" in time zone `tz` (an IANA name; a bad or empty one is UTC). */
export function today(nowMs = Date.now(), tz = "UTC") {
  const fmt = (zone) =>
    new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" }).format(
      new Date(nowMs),
    );
  try {
    return fmt(tz || "UTC");
  } catch {
    return fmt("UTC");
  }
}

/**
 * Board column for a finished run.
 *   agentExit: the agent process exit code; resultEvent: the final stream-json "result" event (or null);
 *   today: "YYYY-MM-DD" a gated-until date must be after (default: today in UTC).
 *
 *   no RESULT line, or needs-human=<x>        -> Needs human (a person has to act, or the agent broke);
 *       x must be in `humanCategories` (list; null = any). Any other tag counts as no tag.
 *   BLOCKED, or PARTIAL with an explicit wait tag -> Blocked; with gated-until=<future date> -> Time gated.
 *       The wait tags: blocked-by=#N, "waits on #N", "starts after #N", wait=<reason> (e.g. wait=infra).
 *       Free text in the reason never counts, so "pick window test fails" stays with a person, and
 *       gated-until= alone doesn't gate a PARTIAL.
 *   PASS -> Done, PARKED -> In review, other PARTIAL / FAIL -> Needs human
 */
export function decideStatus({ agentExit, resultEvent, today: day = today(), humanCategories = null }) {
  if (!resultEvent) return { status: "Failed", why: `no result event (agent exit ${agentExit})` };
  if (resultEvent.is_error || resultEvent.subtype !== "success") {
    return { status: "Failed", why: `agent ended with ${resultEvent.subtype ?? "error"}` };
  }
  const r = parseResultLine(resultEvent.result);
  if (!r) return { status: "Needs human", why: "no RESULT: line", result: null };
  let tagNote = "";
  if (r.needsHuman) {
    if (isHumanCategory(r.needsHuman, humanCategories)) {
      return { status: "Needs human", why: `needs-human=${r.needsHuman}`, result: r };
    }
    tagNote = ` (needs-human=${r.needsHuman} is not a person category)`;
  }
  const dep = DEPENDENCY_RE.test(r.line);
  const wait = r.line.match(WAIT_TAG_RE)?.[1]?.toLowerCase() ?? null;
  switch (r.verdict) {
    case "PASS":
      return { status: "Done", why: "RESULT: PASS" + tagNote, result: r };
    case "PARKED":
      return { status: "In review", why: "RESULT: PARKED" + tagNote, result: r };
    case "BLOCKED":
    case "PARTIAL": {
      if (r.verdict === "PARTIAL" && !dep && !wait && !tagNote) {
        return { status: "Needs human", why: "RESULT: PARTIAL", result: r };
      }
      const g = r.gatedUntil;
      if (g && isCalendarDate(g) && g > day) {
        return { status: "Time gated", why: `gated-until=${g}`, gatedUntil: g, result: r };
      }
      const ignored = g ? ` (gated-until=${g} ignored: ${isCalendarDate(g) ? "not after " + day : "not a date"})` : "";
      const what = dep ? "a dependency" : wait ? `wait=${wait}` : "no person";
      return { status: "Blocked", why: `RESULT: ${r.verdict} waits on ${what}${tagNote}${ignored}`, result: r };
    }
    default:
      return { status: "Needs human", why: `RESULT: ${r.verdict}`, result: r };
  }
}

/** A dependency wait: blocked-by=#N, "waits on #N", "starts after #N". */
export const DEPENDENCY_RE = /\b(?:blocked-by=|waits?\s+on:?\s+|waiting\s+(?:on|for):?\s+|starts?\s+after:?\s+)#\d+/i;
/** An explicit wait tag: wait=infra, wait=quota, ... (a tag, never a keyword in the reason). */
export const WAIT_TAG_RE = /(?:^|[\s(,;])wait=([a-z][a-z0-9-]*)/i;

/** Parses AIQ_HUMAN_CATEGORIES ("secret, hand-merge") to a list, or null (any category) when empty. */
export function parseHumanCategories(text) {
  const l = String(text ?? "").split(/[\s,]+/).map((x) => x.trim().toLowerCase()).filter(Boolean);
  return l.length ? l : null;
}

/** Is `cat` a person step? `list` null means every category is (the default). */
export function isHumanCategory(cat, list = null) {
  return !list || list.includes(String(cat).toLowerCase());
}
