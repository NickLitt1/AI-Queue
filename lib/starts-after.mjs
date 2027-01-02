// "Starts after": an approved issue that has to wait for something else starts by itself once that
// happened. Pure functions; the caller reads GitHub.
//
// The marker is a line of its own in the issue's body or in a trusted comment:
//
//   Starts after: #12 merged
//   Starts after: #12 closed, 2026-12-11T09:00-05:00
//   Starts after: #12 merged and #15 closed; releases: hold
//   After #12
//   Blocked by #12 and #15
//
// - `#N merged`: PR #N merged. `#N closed`: issue or PR #N closed (merged counts). `#N done`, and a bare
//   `After #N`: whichever fits, a PR merged or an issue closed.
// - A time needs an offset (`Z` or `+HH:MM`).
// - Conditions are separated by `,` or `and`. All of them, on every marker line, have to be met.
// - `; releases: hold`: once they are met, the label `hold` no longer keeps the issue waiting.
//
// A marker that can't be read keeps the issue waiting and says why: a time with no offset, `merged` on an
// issue, a PR closed without merging, an issue that waits for itself or for one that doesn't exist.
//
// Mentions in prose, in backticks, in code blocks and in HTML comments are not markers.

/** The labels a `releases:` clause may name. */
export const RELEASABLE = Object.freeze(["hold"]);

/** Most conditions per issue, so one runaway marker can't cause many GitHub calls. */
export const MAX_CONDITIONS = 8;

const MARKER_RE =
  /^[ \t]*(?:(?:[-*+>]|\d+\.)[ \t]+)*(?:\*\*|__)?starts[ \t]+after(?:\*\*|__)?[ \t]*:(?:\*\*|__)?[ \t]*(.*)$/i;
const REF_RE =
  /^(?:(?:pr|pull|issue)\s+)?#(\d{1,9})\s+(?:is\s+|gets\s+|was\s+)?(merged|closed|done)$/i;
/** `After #N` / `Blocked by #N[, #M…]` — the whole line is the keyword and refs, nothing else. */
const ORDER_REF = String.raw`(?:(?:pr|pull|issue)[ \t]+)?#\d{1,9}(?:[ \t]+(?:(?:is|gets|was)[ \t]+)?(?:merged|closed|done))?`;
const ORDER_RE = new RegExp(
  String.raw`^[ \t]*(?:(?:[-*+>]|\d+\.)[ \t]+)*(?:\*\*|__)?(?:after|blocked[ \t]+by)(?:\*\*|__)?[ \t]*:?(?:\*\*|__)?[ \t]*(` +
    ORDER_REF +
    String.raw`(?:[ \t]*(?:,|&|\band\b)[ \t]*` +
    ORDER_REF +
    String.raw`)*)[ \t]*\.?[ \t]*$`,
  "i",
);
const TIME_RE =
  /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}(?::\d{2})?)(Z|[+-]\d{2}:\d{2})$/i;

const clip = (s, n = 120) =>
  String(s ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, n);

/** The marker lines in one text: fenced code blocks and HTML comments are skipped. */
export function markerLines(text) {
  const out = [];
  let fence = null;
  const src = String(text ?? "").replace(/<!--[\s\S]*?-->/g, "");
  for (const line of src.split(/\r?\n/)) {
    const f = /^[ \t]*(```+|~~~+)/.exec(line);
    if (f) {
      if (!fence) fence = f[1][0];
      else if (f[1][0] === fence) fence = null;
      continue;
    }
    if (fence) continue;
    const m = MARKER_RE.exec(line);
    if (m) {
      out.push(m[1].replace(/`/g, "").trim());
      continue;
    }
    const o = ORDER_RE.exec(line);
    if (o)
      out.push(
        [
          ...o[1].matchAll(
            /#(\d{1,9})(?:\s+(?:(?:is|gets|was)\s+)?(merged|closed|done))?/gi,
          ),
        ]
          .map((r) => `#${Number(r[1])} ${(r[2] ?? "done").toLowerCase()}`)
          .join(", "),
      );
  }
  return out;
}

/** One condition token → `{ kind, ref?, at?, text }` or `{ error }`. */
export function parseCondition(token) {
  const t = String(token ?? "")
    .replace(/\*\*|__/g, "")
    .trim()
    .replace(/[.]$/, "");
  const ref = REF_RE.exec(t);
  if (ref)
    return {
      kind: ref[2].toLowerCase(),
      ref: Number(ref[1]),
      text: `#${Number(ref[1])} ${ref[2].toLowerCase()}`,
    };
  const tm = TIME_RE.exec(t);
  if (tm) {
    const iso = `${tm[1]}T${tm[2].length === 5 ? `${tm[2]}:00` : tm[2]}${tm[3].toUpperCase()}`;
    const ms = Date.parse(iso);
    if (Number.isFinite(ms))
      return { kind: "time", at: new Date(ms).toISOString(), text: t };
    return { error: `not a valid time: "${clip(t, 60)}"` };
  }
  if (/^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2})?)?$/.test(t))
    return {
      error: `time "${clip(t, 60)}" needs an offset (Z or ±HH:MM), e.g. 2026-12-11T09:00-05:00`,
    };
  return { error: `unparseable condition: "${clip(t, 60)}"` };
}

/** One marker line's payload → `{ conditions, releases, problems }`. */
export function parseMarker(payload) {
  const problems = [];
  const conditions = [];
  const releases = [];
  const [head, ...clauses] = String(payload ?? "").split(";");
  for (const c of clauses) {
    const r = /^\s*releases?\s*:\s*(.*)$/i.exec(c);
    if (!r) {
      if (c.trim()) problems.push(`unparseable clause: "${clip(c, 60)}"`);
      continue;
    }
    for (const name of r[1].split(/\s*,\s*|\s+and\s+/i).map((s) => s.trim())) {
      if (!name) continue;
      const label = name.replace(/`/g, "").toLowerCase();
      if (RELEASABLE.includes(label)) releases.push(label);
      else
        problems.push(
          `releases: "${clip(name, 40)}" is not releasable (only ${RELEASABLE.join(", ")})`,
        );
    }
  }
  const tokens = head
    .split(/\s*,\s*|\s+and\s+|\s*&\s*/i)
    .map((s) => s.trim())
    .filter(Boolean);
  if (!tokens.length) problems.push("empty marker: no condition given");
  for (const tok of tokens) {
    const c = parseCondition(tok);
    if (c.error) problems.push(c.error);
    else conditions.push(c);
  }
  return { conditions, releases, problems };
}

/**
 * Every marker in `sources` (`[{ source, text }]`, e.g. the body and each allowed comment) →
 * one ANDed gate `{ present, conditions, releases, problems, sources }`.
 * `self` (the item's own number) makes `#self` a problem.
 */
export function parseStartsAfter(sources, { self = null } = {}) {
  const conditions = [];
  const releases = new Set();
  const problems = [];
  const from = [];
  for (const s of sources ?? []) {
    const lines = markerLines(s?.text);
    if (!lines.length) continue;
    from.push(String(s?.source ?? "body"));
    for (const line of lines) {
      const m = parseMarker(line);
      problems.push(...m.problems);
      for (const r of m.releases) releases.add(r);
      for (const c of m.conditions) {
        if (self !== null && c.ref === self)
          problems.push(`#${c.ref} is this item itself`);
        else if (!conditions.some((x) => x.text === c.text)) conditions.push(c);
      }
    }
  }
  if (conditions.length > MAX_CONDITIONS)
    problems.push(
      `${conditions.length} conditions; at most ${MAX_CONDITIONS} are allowed`,
    );
  const present = from.length > 0;
  const kept = conditions.slice(0, MAX_CONDITIONS);
  return {
    present,
    conditions: kept,
    releases: [...releases].sort(),
    problems,
    sources: from,
  };
}

/** The item numbers a gate needs looked up (each once). */
export const gateRefs = (gate) => [
  ...new Set((gate?.conditions ?? []).filter((c) => c.ref).map((c) => c.ref)),
];

/**
 * Evaluate one condition. `ref` is the lookup for `#N`:
 *   `{ state: "open"|"closed", isPr, merged }`, `{ missing: true }` (404) or `{ error }` /
 *   undefined (not read: stays unmet, never a guess).
 * → `{ ...cond, status: "met"|"waiting"|"problem", why }`.
 */
export function evaluateCondition(cond, ref, now = new Date()) {
  const out = (status, why) => ({ ...cond, status, why });
  if (cond.kind === "time") {
    const due = Date.parse(cond.at);
    return due <= new Date(now).getTime()
      ? out("met", "time passed")
      : out("waiting", `not before ${cond.at}`);
  }
  if (!ref || ref.error)
    return out(
      "waiting",
      `#${cond.ref} not read${ref?.error ? ` (${clip(ref.error, 60)})` : ""}`,
    );
  if (ref.missing) return out("problem", `#${cond.ref} not found`);
  if (cond.kind === "merged") {
    if (!ref.isPr)
      return out(
        "problem",
        `#${cond.ref} is an issue, not a PR — use "#${cond.ref} closed"`,
      );
    if (ref.merged) return out("met", `#${cond.ref} merged`);
    if (ref.state === "closed")
      return out("problem", `#${cond.ref} was closed without merging`);
    return out("waiting", `#${cond.ref} still open`);
  }
  if (cond.kind === "done") {
    // A PR has to merge (closed unmerged is a problem); an issue has to close.
    if (ref.isPr) {
      if (ref.merged) return out("met", `#${cond.ref} merged`);
      if (ref.state === "closed")
        return out("problem", `#${cond.ref} was closed without merging`);
      return out("waiting", `#${cond.ref} still open`);
    }
    if (ref.state === "closed") return out("met", `#${cond.ref} closed`);
    return out("waiting", `#${cond.ref} still open`);
  }
  // closed: an issue or PR (a merged PR is closed too)
  if (ref.state === "closed")
    return out("met", `#${cond.ref} ${ref.merged ? "merged" : "closed"}`);
  return out("waiting", `#${cond.ref} still open`);
}

/**
 * A parsed gate plus lookups → `{ status, conditions, problems, releases, text }`.
 * `status`: "none" (no marker), "met" (every condition met, no problem), "waiting" (something
 * unmet), "problem" (the issue keeps waiting, and the text says why).
 * `lookup(n)` returns the ref shape `evaluateCondition` takes.
 */
export function evaluateGate(
  gate,
  { lookup = () => undefined, now = new Date() } = {},
) {
  if (!gate?.present)
    return {
      status: "none",
      conditions: [],
      problems: [],
      releases: [],
      text: "",
    };
  const conditions = gate.conditions.map((c) =>
    evaluateCondition(c, c.ref ? lookup(c.ref) : undefined, now),
  );
  const problems = [
    ...gate.problems,
    ...conditions.filter((c) => c.status === "problem").map((c) => c.why),
  ];
  const status = problems.length
    ? "problem"
    : conditions.every((c) => c.status === "met")
      ? "met"
      : "waiting";
  return {
    status,
    conditions,
    problems,
    releases: gate.releases,
    text: gateText({ status, conditions, problems }),
  };
}

/** One line for logs: `#3684 merged (still open); 2026-… (met)`. */
export function gateText({ status, conditions = [], problems = [] }) {
  const conds = conditions
    .map((c) => `${c.text} (${c.status === "met" ? "met" : c.why})`)
    .join("; ");
  if (status === "problem")
    return clip(
      `problem: ${problems.join("; ")}${conds ? ` — ${conds}` : ""}`,
      240,
    );
  return clip(conds, 240);
}

