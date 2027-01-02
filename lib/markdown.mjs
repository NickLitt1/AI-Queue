// What a person reads in a Markdown text: its lines without code blocks and HTML comments, so an example
// never counts as an instruction. Pure.

const LIST = String.raw`[ \t]*(?:(?:[-*+>]|\d+[.)])[ \t]+)*`;
// A backtick fence has no other backtick on its line: "```x``` is broken" is a sentence.
const OPEN = new RegExp(`^${LIST}(\`{3,}(?=[^\`]*$)|~{3,})`);
const CLOSE = /^[ \t>]*(`{3,}|~{3,})[ \t]*$/;
// A code span or the start of a comment, whichever comes first: "<!--" inside code is text.
const SPAN_OR_COMMENT = /(?<!`)(`+)(?!`)(?:.*?[^`])\1(?!`)|<!--/g;

/** @param spans false also takes out `code` inside a line */
export function proseLines(text, { spans = true } = {}) {
  const out = [];
  let fence = null;
  let comment = false;
  for (const raw of String(text ?? "").split(/\r?\n/)) {
    if (fence) {
      const c = CLOSE.exec(raw)?.[1];
      if (c && c[0] === fence[0] && c.length >= fence.length) fence = null;
      continue;
    }
    let rest = raw;
    let line = "";
    if (comment) {
      const end = rest.indexOf("-->");
      if (end < 0) continue;
      rest = rest.slice(end + 3);
      comment = false;
    } else {
      fence = OPEN.exec(raw)?.[1] ?? null;
      if (fence) continue;
    }
    while (rest) {
      SPAN_OR_COMMENT.lastIndex = 0;
      const m = SPAN_OR_COMMENT.exec(rest);
      if (!m) {
        line += rest;
        break;
      }
      line += rest.slice(0, m.index);
      rest = rest.slice(m.index + m[0].length);
      if (m[1]) line += spans ? m[0] : " ";
      else {
        const end = rest.indexOf("-->");
        comment = end < 0;
        rest = comment ? "" : rest.slice(end + 3);
      }
    }
    out.push(line);
  }
  return out;
}
