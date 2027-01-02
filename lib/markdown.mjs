// What a person reads in a Markdown text: its lines without code blocks and HTML comments, so an example
// never counts as an instruction. Pure.
//
// It follows GitHub where that decides whether a line is visible. Where it is simpler than GitHub, it
// shows a line GitHub hides, never the other way round: a hidden "After #12" would start work too early.

// A fence, once quote marks are off: on its own line or after a list mark. A backtick fence has no other
// backtick on its line: "```x``` is broken" is a sentence.
const OPEN = /^([ \t]*(?:(?:[-*+]|\d+[.)])[ \t]+)*)(`{3,}(?=[^`]*$)|~{3,})/;
const QUOTE = /^(?: {0,3}|[ \t]*(?:(?:[-*+]|\d+[.)])[ \t]+)+)>[ \t]?/;
const ITEM = /^[ \t]*(?:[-*+]|\d+[.)])[ \t]+/;
// A line that ends the paragraph before it.
const BLOCK = /^[ \t]*(?:$|>|`{3}|~{3}|(?:[-*+]|\d+[.)]|#{1,6})[ \t])/;
const CLOSE = /^[ \t>]*(`{3,}|~{3,})[ \t]*$/;
// A code span or the start of a comment, whichever comes first: "<!--" inside code is text.
const SPAN_OR_COMMENT = /(?<!`)(`+)(?!`)(?:.*?[^`])\1(?!`)|<!---?>|<!--/g;

/** A line without its quote marks, at most `max` of them, and how many there were. */
function unquote(line, max = Infinity) {
  let depth = 0;
  for (let m; depth < max && (m = QUOTE.exec(line)); depth++) line = line.slice(m[0].length);
  return { depth, rest: line };
}

const indentOf = (line) => /^[ \t]*/.exec(line)[0].replace(/\t/g, "    ").length;

/** Where the text of the list item holding line `i` starts, for a line indented `indent`; 0 outside a list. */
function listColumn(lines, i, depth, indent) {
  for (let j = i - 1; j >= 0 && indent; j--) {
    const u = unquote(lines[j], depth);
    if (u.depth < depth) break;
    const item = ITEM.exec(u.rest);
    if (item && item[0].length <= indent) return item[0].length;
    // An unindented line after a blank one is outside any list.
    if (!item && u.rest.trim() && !indentOf(u.rest) && !(j && unquote(lines[j - 1], depth).rest.trim())) break;
  }
  return 0;
}

/** The fence line `i` opens, with the quote depth and list column it is in, or null. */
function openFence(lines, i) {
  const { depth, rest } = unquote(lines[i]);
  const m = OPEN.exec(rest);
  if (!m) return null;
  const indent = indentOf(m[1]);
  const inList = listColumn(lines, i, depth, indent);
  // Four spaces further in than its list, or than the margin, is an indented code block, not a fence.
  if (indent - inList > 3) return null;
  return { mark: m[2], depth, column: /\S/.test(m[1]) ? m[1].length : inList };
}

/** Whether a line is past the quote or list item a block was opened in: the block ends there, closed or not. */
function leaves({ depth, column }, line) {
  const u = unquote(line, depth);
  return u.depth < depth || (u.rest.trim() !== "" && indentOf(u.rest) < column);
}

/**
 * Where the comment opened on line `i` ends: `{ line, closed }`, or null when it is no comment. One that
 * starts a line goes on to its "-->" or to the end of its list item; inside a sentence, only to the end of
 * the paragraph.
 */
function commentEnd(lines, i, startsLine) {
  const box = { depth: 0, column: startsLine ? listColumn(lines, i, 0, indentOf(lines[i])) : 0 };
  if (!startsLine && /^ {0,3}#{1,6}[ \t]/.test(lines[i])) return null;
  for (let j = i + 1; j < lines.length; j++) {
    if (startsLine ? leaves(box, lines[j]) : BLOCK.test(lines[j])) return startsLine ? { line: j - 1, closed: false } : null;
    if (lines[j].includes("-->")) return { line: j, closed: true };
  }
  return startsLine ? { line: lines.length, closed: false } : null;
}

/** @param spans false also takes out `code` inside a line */
export function proseLines(text, { spans = true } = {}) {
  const lines = String(text ?? "").split(/\r?\n/);
  const out = [];
  let fence = null;
  for (let i = 0; i < lines.length; i++) {
    let rest = lines[i];
    if (fence && !leaves(fence, rest)) {
      const c = CLOSE.exec(rest)?.[1];
      if (c && c[0] === fence.mark[0] && c.length >= fence.mark.length) fence = null;
      continue;
    }
    fence = openFence(lines, i);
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
      if (/(?<!\\)(?:\\\\)*\\$/.test(before)) {
        line += m[0]; // "\<!--" is text
        continue;
      }
      if (m[0].endsWith(">")) continue; // "<!-->" is a whole comment
      if (!rest.includes("-->")) {
        const end = commentEnd(lines, i, /^[ \t]*$/.test(line) && indentOf(line) - listColumn(lines, i, 0, indentOf(line)) <= 3);
        if (!end) {
          line += m[0];
          continue;
        }
        i = end.line;
        if (!end.closed) break;
        rest = lines[i];
      }
      rest = rest.slice(rest.indexOf("-->") + 3);
    }
    out.push(line);
  }
  return out;
}
