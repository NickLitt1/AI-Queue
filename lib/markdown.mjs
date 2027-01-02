// What a person reads in a Markdown text: its lines without code blocks and HTML comments, so an example
// never counts as an instruction. Pure.
//
// It follows GitHub where that decides whether a line is visible. Where it is simpler than GitHub, it
// shows a line GitHub hides, never the other way round: a hidden "After #12" would start work too early.

// A fence: at most 3 spaces in, or after a list or quote mark. A backtick fence has no other backtick on its
// line: "```x``` is broken" is a sentence.
const OPEN = /^( {0,3}(?:(?:[-*+>]|\d+[.)])[ \t]+)*)(`{3,}(?=[^`]*$)|~{3,})/;
const CLOSE = /^[ \t>]*(`{3,}|~{3,})[ \t]*$/;
// A code span or the start of a comment, whichever comes first: "<!--" inside code is text.
const SPAN_OR_COMMENT = /(?<!`)(`+)(?!`)(?:.*?[^`])\1(?!`)|<!---?>|<!--/g;

/** Whether a line is past the quote or list item its fence was opened in: the fence ends there, closed or not. */
function leaves(prefix, line) {
  if (prefix.includes(">")) return !/^[ \t]*(?:(?:[-*+]|\d+[.)])[ \t]+)*>/.test(line);
  return /\S/.test(prefix) && /\S/.test(line) && /^[ \t]*/.exec(line)[0].length < prefix.length;
}

/** The line a comment opened on line `i` ends on, or -1 when it is no comment. */
function commentEnd(lines, i, startsLine) {
  for (let j = i + 1; j < lines.length; j++) {
    // Inside a sentence it can't go past the paragraph.
    if (!startsLine && !lines[j].trim()) return -1;
    if (lines[j].includes("-->")) return j;
  }
  return startsLine ? lines.length : -1;
}

/** @param spans false also takes out `code` inside a line */
export function proseLines(text, { spans = true } = {}) {
  const lines = String(text ?? "").split(/\r?\n/);
  const out = [];
  let fence = null;
  for (let i = 0; i < lines.length; i++) {
    let rest = lines[i];
    if (fence && !leaves(fence.prefix, rest)) {
      const c = CLOSE.exec(rest)?.[1];
      if (c && c[0] === fence.mark[0] && c.length >= fence.mark.length) fence = null;
      continue;
    }
    const open = OPEN.exec(rest);
    fence = open && { prefix: open[1], mark: open[2] };
    if (fence) continue;
    let line = "";
    while (rest) {
      SPAN_OR_COMMENT.lastIndex = 0;
      const m = SPAN_OR_COMMENT.exec(rest);
      if (!m) {
        line += rest;
        break;
      }
      const before = rest.slice(0, m.index);
      line += before;
      rest = rest.slice(m.index + m[0].length);
      if (m[1]) {
        line += spans ? m[0] : " ";
        continue;
      }
      if (m[0].endsWith(">")) continue; // "<!-->" is a whole comment
      if (!rest.includes("-->")) {
        const end = commentEnd(lines, i, /^ {0,3}$/.test(line));
        if (end < 0) {
          line += m[0];
          continue;
        }
        i = end;
        rest = lines[end] ?? "-->";
      }
      rest = rest.slice(rest.indexOf("-->") + 3);
    }
    out.push(line);
  }
  return out;
}
