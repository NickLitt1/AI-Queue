// "Fixes #12" in a PR's body: which issues it says it closes. GitHub itself links them only for PRs into
// the default branch, so a repo with another base branch needs this. Pure.

import { proseLines } from "./markdown.mjs";

const CLOSE_RE = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s*:?\s+((?:#\d+(?:\s*,\s*|\s+and\s+|\s+)?)+)/gi;
const NEGATED_RE =
  /\b(?:do\s+not|does\s+not|did\s+not|don['\u2019]?t|doesn['\u2019]?t|didn['\u2019]?t|won['\u2019]?t|will\s+not|should\s+not|shouldn['\u2019]?t|not|never|no)\s+$/i;

/**
 * The issue numbers of `repo` a PR body says it closes. Code and HTML comments don't count (a PR
 * template's example), and neither does "does not fix #12".
 */
export function closedIssues(body, repo) {
  const slug = repo.replace(/[.]/g, "\\.");
  const text = proseLines(body, { spans: false }).join("\n")
    // GitHub also takes "Fixes owner/repo#12" and the issue's address.
    .replace(new RegExp(`(?<![\\w./-])(?:https?://github\\.com/${slug}/issues/|${slug}#)(?=\\d)`, "gi"), "#");
  const closes = new Set();
  for (const m of text.matchAll(CLOSE_RE)) {
    // Without emphasis, so "do **not** close #12" still says no.
    const before = text.slice(Math.max(0, m.index - 32), m.index).replace(/[*_`~]/g, "");
    if (!NEGATED_RE.test(before)) for (const n of m[1].matchAll(/#(\d+)/g)) closes.add(Number(n[1]));
  }
  return [...closes].sort((a, b) => a - b);
}
