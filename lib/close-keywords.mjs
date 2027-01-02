// "Fixes #12" in a PR's body: which issues it says it closes. GitHub itself links them only for PRs into
// the default branch, so a repo with another base branch needs this.
export const CLOSE_RE =
  /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s*:?\s+((?:#\d+(?:\s*,\s*|\s+and\s+|\s+)?)+)/gi;
export const NEGATED_RE =
  /\b(?:do\s+not|does\s+not|did\s+not|don['\u2019]?t|doesn['\u2019]?t|didn['\u2019]?t|won['\u2019]?t|will\s+not|should\s+not|shouldn['\u2019]?t|not|never|no)\s+$/i;

/** Split body keyword matches into { closes, negated } issue-number lists. */
export function scanClosingKeywords(body) {
  const closes = new Set(),
    negated = new Set(),
    phrases = [];
  const text = String(body ?? "");
  for (const m of text.matchAll(new RegExp(CLOSE_RE.source, "gi"))) {
    // Strip markdown emphasis/code so "do **not** close #N" still reads as negated.
    const before = text
      .slice(Math.max(0, m.index - 32), m.index)
      .replace(/[*_`~]/g, "");
    const neg = NEGATED_RE.test(before);
    for (const n of m[1].matchAll(/#(\d+)/g))
      (neg ? negated : closes).add(Number(n[1]));
    if (neg)
      phrases.push((before.match(/(\S+\s+){0,2}$/)?.[0] ?? "") + m[0].trim());
  }
  const sort = (s) => [...s].sort((a, b) => a - b);
  return { closes: sort(closes), negated: sort(negated), phrases };
}
