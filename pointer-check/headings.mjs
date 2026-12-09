// The heading pointer: a file pointer, an arrow and a quoted text. This file finds one after a
// file pointer. It lists the targets in a Markdown file, and it matches and ranks the text against
// them. A Markdown file, an arrow and an unquoted word fail with a refusal.

import { posix } from "node:path";
import { extensionOf, MARKDOWN_EXTENSIONS, markdownLines } from "./scan.mjs";

// What follows a file pointer to make it a heading pointer.
const HEADING_AFTER = /^\s*(→|->)\s*"([^"]+)"/;
// The same with a word in place of the quoted text, emphasis or a quote mark that is not `"` ahead
// of it: `GLOSSARY.md` → Ready frontier, `GLOSSARY.md` → **Software factory**, `zone-move.md` → 4A.
const UNQUOTED_HEADING_AFTER = /^\s*(→|->)\s*[*_“”„‘'«]*([\p{L}\p{N}].*)/u;

// The heading pointer that follows a file pointer's backticked span, `after` the text after the
// span; undefined when none does.
export function headingPointerAfter(filePointer, span, after, { repo, file }) {
  const quoted = HEADING_AFTER.exec(after);
  const unquoted = UNQUOTED_HEADING_AFTER.exec(after);
  if (quoted && filePointer.located) return headingPointer(filePointer, quoted[1], quoted[2], { repo, file });
  if (unquoted && filePointer.located && MARKDOWN_EXTENSIONS.has(extensionOf(filePointer.display))) {
    return unquotedHeadingPointer(span, unquoted[1], unquoted[2]);
  }
  return undefined;
}

// What a heading pointer may land on in one Markdown text: each heading, each table row's first
// cell and each bold run that opens a line or a list item, as { key, isHeading }.
// A bold run that wraps counts to its line's end: the frozen TODO ledger's item titles wrap.
export function headingTargetsIn(text) {
  const found = [];
  for (const { text: line } of markdownLines(text)) {
    const title = /^ {0,3}#{1,6}\s+(.*?)(?:\s+#+)?\s*$/.exec(line)?.[1];
    const other =
      /^\s*\|((?:[^|\\]|\\.)*)\|/.exec(line)?.[1] ??
      /^[\s>]*(?:(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?)?\*\*(.+?)(?:\*\*|$)/.exec(line)?.[1];
    const key = headingKey(title ?? other ?? "");
    if (key) found.push({ key, isHeading: title !== undefined });
  }
  return found;
}

// A file pointer's heading: how many targets in the files it lands on the quoted text names, by
// their whole text or by their lead, the text before a qualifier ("Where a fact goes" names
// `## Where a fact goes (2026-10-03)`), counting only the best-ranked (rankOf). Leads are how the
// tree cites (67 of the umbrella's 194 resolving heading pointers, measured 2026-10-25), and a
// qualifier carries dates that change; the price is that a removed heading whose text leads a
// surviving one goes unseen. A bare file name names the file beside the pointer's own when there
// is one, as a reader takes it, unless that is the pointer's own file (a nested `CLAUDE.md` naming
// `CLAUDE.md` means the root's). Skipped unless the file pointer itself resolves, which fails it
// otherwise.
//
// A file named `GLOSSARY.md` with a `glossary/` folder beside it is a glossary's index, and a
// pointer to it names a term wherever its entry is: it also lands on each headword of a group file
// directly in that folder (glossaryOf). When it lands on nothing but names an old name on the
// glossary's Old name list, its refusal names the new term.
function headingPointer(filePointer, arrow, text, { repo, file }) {
  const pointer = {
    display: `\`${filePointer.display}\` ${arrow} "${text}"`,
    heading: true,
    resolve: () => {
      if (filePointer.resolve() !== 1) return undefined;
      const { owner, path } = filePointer.located();
      const beside = owner === repo && !path.includes("/") ? posix.join(posix.dirname(file), path) : undefined;
      const landed = beside !== file && owner.fileSet.has(beside) ? [beside] : owner.pathTargets(path);
      const files = landed.filter((markdown) => MARKDOWN_EXTENSIONS.has(extensionOf(markdown)));
      if (files.length === 0) return undefined;
      const key = headingKey(text);
      const glossaries = files.map((markdown) => owner.glossaryOf(markdown)).filter(Boolean);
      const ranks = [...files.flatMap((markdown) => owner.headingTargets(markdown)), ...glossaries.flatMap((glossary) => glossary.headwords)]
        .map((target) => rankOf(target, key))
        .filter((rank) => rank !== undefined);
      if (ranks.length === 0) {
        const renamed = glossaries.flatMap((glossary) => glossary.oldNames).find((row) => row.keys.includes(key));
        if (renamed) pointer.refusal = `${pointer.display} names an old name of the glossary: its new term is "${renamed.new}"`;
        return 0;
      }
      const best = Math.min(...ranks);
      return ranks.filter((rank) => rank === best).length;
    },
  };
  return pointer;
}

// The base name of a glossary's index, and the folder beside it that holds its group files.
export const GLOSSARY_INDEX = "GLOSSARY.md";
export const GLOSSARY_FOLDER = "glossary";

// A group file's headwords: each bold run that opens a paragraph, as { key, isHeading: false }. A
// bold term inside a definition, which may wrap to open a line, mentions a term and is not one.
export function headwordTargetsIn(text) {
  const found = [];
  let previous;
  for (const { line, text: current } of markdownLines(text)) {
    const opens = previous === undefined || previous.line !== line - 1 || /^\s*(#.*)?$/.test(previous.text);
    const headword = opens ? /^\*\*(.+?)\*\*/.exec(current)?.[1] : undefined;
    const key = headingKey(headword ?? "");
    if (key) found.push({ key, isHeading: false });
    previous = { line, text: current };
  }
  return found;
}

// An Old name list's rows, from the JSON text of each of its files: { new, keys }, the keys the
// old name and, unless its row says `"plural": false`, its plural, as a pointer's text is compared.
// A file that is not such a list gives no rows; the check that owns the list judges its form.
export function oldNameRowsIn(texts) {
  const rows = [];
  for (const text of texts) {
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      continue;
    }
    if (!Array.isArray(parsed)) continue;
    for (const row of parsed) {
      if (typeof row?.old !== "string" || typeof row.new !== "string") continue;
      const keys = [headingKey(row.old)];
      if (row.plural !== false) keys.push(headingKey(pluralOf(row.old)));
      rows.push({ new: row.new, keys });
    }
  }
  return rows;
}

// The regular plural of a name's last word: "es" after s, x, z, ch or sh, "ies" for a "y" after a
// consonant, else "s". The same rule as the Old name list's own check, so both read a row alike.
function pluralOf(name) {
  if (/(?:s|x|z|ch|sh)$/i.test(name)) return `${name}es`;
  if (/[^aeiou]y$/i.test(name)) return `${name.slice(0, -1)}ies`;
  return `${name}s`;
}

// A heading named without quotes fails wherever its file is, a sibling's that is not checked out
// too, and lands on nothing: where its text ends ("→ Ready frontier): first") is a guess, and a wrong
// guess would fail a pointer whose heading exists. The text the message quotes is cut at the first
// mark that ends a heading in prose, a hint for its writer, never resolved.
const UNQUOTED_HEADING_END = /[()[\]{},;:!?"“”„«»*_`|<>→—–]|\.(?=\s+[^a-z]|\s*$)|\s-+>?\s/;

function unquotedHeadingPointer(span, arrow, rest) {
  const text = rest.split(UNQUOTED_HEADING_END)[0].replace(/\s+/g, " ").trim();
  return {
    refusal: `${span} ${arrow} ${text} names a heading without quotes: write ${span} ${arrow} "${text}"`,
    resolve: () => 0,
  };
}

// A lead ends at a qualifier's opening punctuation; a section number (`7.1`) leads its title too.
const LEAD_END = /^(?:\s*[([—–→]|[.,:;!?](?:\s|$)|\s+-\s)/;
const SECTION_NUMBER = /^\d+(?:\.\d+)*\.?$/;

// How well a target answers a heading pointer's text, lower is better; undefined when it does not.
// A heading outranks a table key or bold run, then a whole text outranks a lead, so the bold
// summary line naming a section below it, or a longer heading the text only leads, is not a
// second target.
function rankOf(target, key) {
  if (!target.key.startsWith(key)) return undefined;
  const rest = target.key.slice(key.length);
  const lead = LEAD_END.test(rest) || (SECTION_NUMBER.test(key) && /^\s/.test(rest));
  if (rest !== "" && !lead) return undefined;
  return (target.isHeading ? 0 : 2) + (rest === "" ? 0 : 1);
}

// What a heading pointer's text and a target are compared as: case, emphasis, strikethrough, code
// backticks, curly apostrophes and curly double quotes never decide a match. A pointer's text
// cannot hold a straight double quote, so it quotes a title's own as curly ones (the frozen
// TODO ledger's `**"Pozovi kurira" is not idempotent`).
function headingKey(text) {
  return text
    .replace(/[`*~]/g, "")
    .replace(/’/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}
