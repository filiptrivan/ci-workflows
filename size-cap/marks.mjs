// The Size cap's exemption marks, each a break of its own (spec pacms-workspace#4728): a mark is no
// way around the cap. size-cap.mjs judges them through the Ratchet module, as it judges the files over
// the cap, so a mark the merge-base holds passes and only a new one is refused.
//
//   - An exemption line no script of the repo names: a `.gitattributes` line that sets
//     `linguist-generated`, `linguist-vendored`, `-diff` or `binary`, or a macro (`[attr]<name>`) that
//     sets one of them. A line is its own id, so editing a line makes it new, and a new file under an
//     old line (an EF migration's designer) passes. A script names a line when its text holds the
//     line's pattern, or a file name in it (`openapi.json`, `.generated.cs`). Markdown, tests,
//     fixtures, the `.gitattributes` files and the files the tree exempts are no script.
//   - A `size-cap=` mark that widens a file's cap: a cap over the cap each merge-base gives the file.
//     Its break is relative to the merge-base, so it is read against the merge-bases.
//   - A `size-cap` mark that narrows nothing (`size-cap=10,000`, `size-cap=20000`), so a narrowed cap
//     never quietly stops binding.

import { namesIn } from "../ratchet/trees.mjs";
import { grouped } from "./size-refusal.mjs";

export const CAP_BYTES = 20_000;
export const CAP_MARK = "size-cap";

export const EXEMPTION_FIX =
  "A mark that exempts a file from the cap is right only for a file that a script of this repo\n" +
  "writes, or another project's file a script copies in. Remove the mark, and split the file if it is\n" +
  "over the cap. When a tool writes the file, name the file in the script that runs the tool.";
export const WIDENED_FIX = "A size-cap mark only narrows a cap. Keep the cap of the merge-base, and cut the file to fit it.";
export const BAD_MARK = `A ${CAP_MARK} mark takes a whole number of bytes under 20,000, as ${CAP_MARK}=10000.`;

const narrows = (value) => /^[1-9]\d*$/.test(value) && Number(value) < CAP_BYTES;

/** The cap a file's size-cap attribute `value` gives it. */
export const capOf = (value) => (narrows(value) ? Number(value) : CAP_BYTES);

const bytes = (cap) => `${grouped(cap)} bytes`;

/** The file at `path` on each of `bases` (size-cap.mjs readings) that holds it. */
export const onBases = (bases, path) => bases.flatMap((base) => (base.files.has(path) ? [base.files.get(path)] : []));

const isAttributesFile = (path) => path === ".gitattributes" || path.endsWith("/.gitattributes");

// The attributes that take a file out of the cap's judging (size-cap.mjs `readTree`).
const EXEMPTING = new Set(["linguist-generated", "linguist-generated=true", "linguist-vendored", "linguist-vendored=true", "-diff", "binary"]);

/**
 * Each exemption line of `reading`'s `.gitattributes` files: a Map from its id, `<file>: <pattern>
 * <attributes>`, to its pattern. A comment opens only at a line's start, as git reads it.
 */
function exemptionLines(reading) {
  const files = [...reading.files.values()].filter((file) => isAttributesFile(file.path));
  const rows = files.flatMap((file) =>
    reading
      .text(file)
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith("#"))
      .map((line) => ({ file: file.path, words: line.split(/\s+/) })),
  );
  const exempting = new Set(EXEMPTING);
  for (const { words } of rows) {
    if (words[0].startsWith("[attr]") && words.slice(1).some((word) => exempting.has(word))) exempting.add(words[0].slice("[attr]".length));
  }
  const lines = new Map();
  for (const { file, words } of rows) {
    const [pattern, ...attributes] = words;
    if (!pattern.startsWith("[attr]") && attributes.some((word) => exempting.has(word))) lines.set(`${file}: ${words.join(" ")}`, pattern);
  }
  return lines;
}

/** What a script holds when it writes the files `pattern` matches: its literal parts, and the file names in them. */
function namesOf(pattern) {
  const names = new Set();
  for (const part of pattern.replace(/^\//, "").split(/[*?[\]]+/)) {
    const literal = part.replace(/^\/+|\/+$/g, "");
    const last = literal.slice(literal.lastIndexOf("/") + 1);
    // A word under 6 characters (`dist`, `output`'s `out`) or a bare extension (`.json`) is in nearly
    // every script, so it names nothing. A name with a dot names a file from 4 characters on
    // (`a.ts`), and `.generated.cs` still names a kind of file.
    const named = (name) => (name.length >= 6 || name.includes(".")) && !/^\.[^.]*$/.test(name) && name.length >= 4;
    if (named(literal)) names.add(literal);
    if (last.includes(".") && named(last)) names.add(last);
  }
  return [...names];
}

const SCRIPTS = ["**/*.md", "**/*.mdx", "**/.gitattributes", "**/*.test.*", "**/*.spec.*", "**/*.fixtures.*", "**/*Tests.cs"].map((glob) => `:(exclude,glob)${glob}`);

/** The rule of an exemption line no script of the repo names. */
const exemptionRule = {
  name: "size cap",
  kind: "exact",
  fix: () => EXEMPTION_FIX,
  onBase: () => "no such line",
  breaks: (reading) => {
    const lines = [...exemptionLines(reading)].map(([id, pattern]) => ({ id, names: namesOf(pattern) }));
    const exempt = (path) => reading.exempt(path);
    const found = [
      ...new Set(
        namesIn(reading.tree, [...new Set(lines.flatMap(({ names }) => names))], SCRIPTS)
          .filter(({ path }) => !exempt(path))
          .map(({ match }) => match),
      ),
    ];
    const breaks = new Map();
    for (const { id, names } of lines) {
      if (names.some((name) => found.some((match) => match.includes(name)))) continue;
      breaks.set(id, names.length > 0 ? `a mark that exempts files from the cap, and no script of this repo names ${names.join(" or ")}` : "a mark that exempts files from the cap, and its pattern names no file");
    }
    return breaks;
  },
};

/** The rule of a size-cap mark that widens a file's cap over each merge-base's. */
const widenedRule = {
  name: "size cap",
  kind: "exact",
  fix: () => WIDENED_FIX,
  breaks: (reading, { bases }) => {
    const breaks = new Map();
    for (const file of reading.files.values()) {
      const caps = onBases(bases, file.path).map((before) => before.cap);
      if (caps.length > 0 && file.cap > Math.max(...caps)) breaks.set(`${file.path}: its cap`, bytes(file.cap));
    }
    return breaks;
  },
};

/** The rule of a size-cap mark that narrows nothing. */
const badMarkRule = {
  name: "size cap",
  kind: "exact",
  fix: () => BAD_MARK,
  onBase: () => "no such mark",
  breaks: (reading) => {
    const breaks = new Map();
    for (const [path, marks] of reading.marks) {
      const value = marks[CAP_MARK];
      if (value === "unspecified" || value === "unset" || narrows(value)) continue;
      breaks.set(`${path}: its mark ${value === "set" ? CAP_MARK : `${CAP_MARK}=${value}`}`, "a mark that narrows nothing");
    }
    return breaks;
  },
};

/**
 * The rules of the Size cap's marks, for a change's merge-bases, each a size-cap.mjs reading. A
 * widened cap's line gives the widest cap the merge-bases give the file.
 */
export function markRules(bases) {
  const baseCap = (path) => Math.max(...onBases(bases, path).map((before) => before.cap));
  return [exemptionRule, { ...widenedRule, onBase: (id) => bytes(baseCap(id.slice(0, -": its cap".length))) }, badMarkRule];
}
