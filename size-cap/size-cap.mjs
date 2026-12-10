#!/usr/bin/env node
// The Size cap: a hand-written file holds at most 5,000 tokens, counted as its bytes / 4, so
// 20,000 bytes (a file at exactly 20,000 passes), unless its repo's Over-cap list holds it.
//
// A `size-cap=<bytes>` mark in the repo's `.gitattributes` narrows the cap of each file it matches
// to that whole number under 20,000 (`/CLAUDE.md size-cap=10000`, for a resident file every
// session loads), beside the marks that exempt a file, so a file's cap is read in one place. A mark
// that narrows nothing (`size-cap=10,000`) fails, so a narrowed cap never quietly stops binding; no
// mark raises the cap.
//
//   node size-cap.mjs --staged         a pre-commit hook's call: the files the commit adds or
//                                      modifies, and the staged list against HEAD's; in a merge,
//                                      only its own changes (own-changes/own-changes.mjs)
//   node size-cap.mjs [--base <ref>]   CI's call: every file HEAD tracks, and its list against
//                                      <ref>'s, a pull request's base or a push's previous tip
//   node size-cap.mjs --write-list     writes the list from the staged tree, as the commit that
//                                      installs the check does: an entry for each judged file over
//                                      the cap
//
// Exits 1 printing every refusal, 0 otherwise, 2 when it cannot run (git fails, --base names no
// commit, or the repo's `.size-cap.json` is broken).
//
// What is judged: every tracked text file, measured as its blob, at pre-commit the staged one,
// never the working-tree file another session may be editing; unless the repo's `.gitattributes`
// marks it `linguist-generated` or `linguist-vendored`, or git treats it as binary. No list of
// extensions: one lets through every hand-written kind it forgets.
//
// A refusal's text and its recipes: size-refusal.mjs. The recipes name no repo's files. A repo
// that writes down how a kind of file stays small says where in its own `.size-cap.json`, read
// from the judged tree as the Over-cap list is: `{ "guides": { "resident": "docs/rules.md" } }`
// prints "This repo's guide: docs/rules.md." under each resident file's recipe. A kind it does not
// know, or a guide that is not text, stops the check, so a typo never silently drops a guide.
//
// The Over-cap list is the folder `.over-cap-list/` at the repo's root. It holds one empty file
// for each entry: the entry of `src/orders.ts` is `.over-cap-list/src/orders.ts.entry`. With one
// file for each entry, two changes that each remove or add an entry never conflict in git. The
// one-file lists conflicted 4 times in 39 hours, 3 in pa-cms and 1 in spiderly (spec
// pacms-workspace#4481, measured 2026-12-09), as parallel splits removed adjacent lines. The `.entry` ending keeps an entry from
// matching a tool's glob (`*.test.mjs`, `*.json`, `CLAUDE.md`). An empty `.over-cap-list/.gitkeep`
// keeps the folder when its last entry goes, so an emptied list is still a list. A repo that has
// not moved its list yet holds `.over-cap-list` as one file, one path per line. The check reads it
// as the same list. The list itself is never judged:
//   - a listed file over the cap passes;
//   - a listed file now under the cap, deleted or renamed fails until the commit removes its entry;
//   - an entry added fails, so the list only shrinks, and a renamed file is a new, unlisted path;
//   - a file in the folder that is no entry and no `.gitkeep` fails, since it names no path;
//   - a folder without its `.gitkeep` fails.
// An entry is stale when its file is gone or no longer over the cap. A mark or a NUL that exempts a
// listed file leaves its entry alone, since the file is still over the cap. Where HEAD or the base
// holds no list, the list is compared with the last one their history holds. So deleting the list
// in one push never lets the next add an entry. A history that never held one is the commit that
// installs the check, and it adds no entry. At pre-commit an entry is judged only when the commit
// touches its file or removes the entry, so another file's stale entry never blocks a commit. The
// folder's other files are judged only when the commit touches the folder. CI judges them all.

import { spawnSync } from "node:child_process";
import { mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { ownChanges, parentLines } from "../own-changes/own-changes.mjs";
import { RECIPES, sizeRefusal } from "./size-refusal.mjs";

const CAP_BYTES = 20_000;
const LIST = ".over-cap-list";
const FOLDER = `${LIST}/`;
const ENTRY = ".entry";
const KEEP = `${FOLDER}.gitkeep`;
// Plain JSON, never JSONC: a caller's test harness copies this file and its relative imports only,
// so it imports no parser.
const SETTINGS = ".size-cap.json";
const CAP_MARK = "size-cap";

export const STALE_ENTRY = "on the Over-cap list but now under the cap (or deleted, or renamed): remove its entry in this commit";
export const ADDED_ENTRY = "an entry added to the Over-cap list: the list only shrinks; split the file instead";
export const NOT_AN_ENTRY = `in the Over-cap list's folder, but its name does not end in ${ENTRY}, so it names no path: delete it`;
export const NO_KEEP = "the Over-cap list's folder lacks this empty file, which keeps the folder when its last entry goes: add it";
export const BAD_MARK = `narrows nothing: a ${CAP_MARK} mark takes a whole number of bytes under 20,000, as ${CAP_MARK}=10000`;
export const SETTINGS_SHAPE = '{ "guides": { "<kind>": "<where this repo says how such a file stays small>" } }';

// git's own test for binary content, buffer_is_binary(): a NUL in the first 8,000 bytes.
const BINARY_PROBE_BYTES = 8_000;

/** Why the check cannot run, which exits 2. */
class CannotRun extends Error {}

/**
 * git's stdout for `args`, a Buffer; throws CannotRun when git fails. A mark exempts a file only
 * from the repo's own `.gitattributes`, so a person's global attributes file and the system's are
 * not read; a clone's `.git/info/attributes` still is, since git has no switch for it.
 */
function git(args, input) {
  const run = spawnSync("git", ["-c", "core.quotePath=false", "-c", "core.attributesFile=/dev/null", ...args], {
    input,
    maxBuffer: 2 ** 30,
    env: { ...process.env, GIT_ATTR_NOSYSTEM: "1" },
  });
  if (run.status !== 0) throw new CannotRun(`git ${args.join(" ")}: ${(run.stderr ?? "").toString().trim() || run.error?.message}`);
  return run.stdout;
}

const nulSeparated = (buffer) => buffer.toString("utf8").split("\0").filter(Boolean);

// A regular file's mode, 100644 or 100755: never a symlink (120000) or a submodule (160000).
const REGULAR = /^100[0-7]{3}$/;

/**
 * Each regular file `args` lists, as `{ path, sha }`: `ls-files -s` and `ls-tree -r` both print
 * `<mode> <fields>\t<path>`, the sha the `shaAt`th field.
 */
function regularFiles(args, shaAt) {
  return nulSeparated(git(args)).flatMap((entry) => {
    const tab = entry.indexOf("\t");
    const fields = entry.slice(0, tab).split(" ");
    return REGULAR.test(fields[0]) ? [{ path: entry.slice(tab + 1), sha: fields[shaAt] }] : [];
  });
}

const stagedFiles = () => regularFiles(["ls-files", "-s", "-z"], 1);
const committedFiles = (ref) => regularFiles(["ls-tree", "-r", "-z", ref], 2);

const isCommit = (ref) => spawnSync("git", ["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`]).status === 0;

/** `files` with each blob's `bytes`. */
function withSizes(files) {
  if (files.length === 0) return [];
  const sizes = git(["cat-file", "--batch-check=%(objectsize)"], files.map((file) => `${file.sha}\n`).join(""))
    .toString("utf8")
    .split("\n");
  return files.map((file, at) => ({ ...file, bytes: Number(sizes[at]) }));
}

const isSet = (value) => value === "set" || value === "true";

/**
 * Each of `files`' marks in `.gitattributes`, read where `attributeSource` (a `git check-attr`
 * flag) says: a Map from its path to `{ <attribute>: <value> }`.
 */
function marksOf(files, attributeSource) {
  const marks = new Map(files.map((file) => [file.path, {}]));
  if (files.length === 0) return marks;
  // `-z` prints `<path>\0<attribute>\0<value>\0` for each, and a value may be empty (`attr=`).
  const fields = git(
    ["check-attr", "-z", "--stdin", ...attributeSource, CAP_MARK, "linguist-generated", "linguist-vendored", "diff"],
    files.map((file) => `${file.path}\0`).join(""),
  )
    .toString("utf8")
    .split("\0");
  for (let at = 0; at + 2 < fields.length; at += 3) marks.get(fields[at])[fields[at + 1]] = fields[at + 2];
  return marks;
}

/**
 * The files of `files` the cap judges: unless their `marks` mark one generated or vendored, or git
 * treats it as binary.
 */
function judgedFiles(files, marks) {
  const text = files.filter(({ path }) => {
    const mark = marks.get(path);
    return !isSet(mark["linguist-generated"]) && !isSet(mark["linguist-vendored"]) && mark.diff !== "unset";
  });
  if (text.length === 0) return [];
  // `--batch` prints each blob as `<sha> blob <size>\n<content>\n`.
  const blobs = git(["cat-file", "--batch"], text.map((file) => `${file.sha}\n`).join(""));
  let offset = 0;
  return text.filter((file) => {
    const start = blobs.indexOf(0x0a, offset) + 1;
    offset = start + file.bytes + 1;
    return !blobs.subarray(start, start + Math.min(file.bytes, BINARY_PROBE_BYTES)).includes(0);
  });
}

const narrows = (value) => /^[1-9]\d*$/.test(value) && Number(value) < CAP_BYTES;

/**
 * The files of `files` over their cap, each with its `cap`: `big`, the path of every one, and
 * `judged`, those the cap judges, `.gitattributes` read as `attributeSource` says; and `badMarks`,
 * each file whose size-cap mark narrows nothing, with its `mark`.
 */
function overCap(files, attributeSource) {
  const sized = withSizes(files.filter((file) => file.path !== LIST && !file.path.startsWith(FOLDER)));
  const marks = marksOf(sized, attributeSource);
  const big = [];
  const badMarks = [];
  for (const file of sized) {
    const mark = marks.get(file.path)[CAP_MARK];
    const narrowed = narrows(mark);
    if (!narrowed && mark !== "unspecified" && mark !== "unset") badMarks.push({ path: file.path, mark });
    const cap = narrowed ? Number(mark) : CAP_BYTES;
    if (file.bytes > cap) big.push({ ...file, cap, ...(narrowed && { narrowedBy: CAP_MARK }) });
  }
  return { big: new Set(big.map((file) => file.path)), judged: judgedFiles(big, marks), badMarks };
}

/** The text of `path` in `treeish` (`HEAD`, a base, or "" for the index), or null when it holds none. */
function blobAt(treeish, path) {
  // `--batch` answers `<spec> missing` for a path the tree lacks, or a HEAD not yet born.
  const out = git(["cat-file", "--batch"], `${treeish}:${path}\n`);
  const header = out.subarray(0, out.indexOf(0x0a)).toString("utf8");
  if (header.endsWith(" missing")) return null;
  return out.subarray(header.length + 1, header.length + 1 + Number(header.split(" ")[2])).toString("utf8");
}

/** The path of each file in the list's folder in `treeish` ("" for the index). */
function folderAt(treeish) {
  if (treeish === "") return nulSeparated(git(["ls-files", "-z", "--", FOLDER]));
  if (!isCommit(treeish)) return [];
  return nulSeparated(git(["ls-tree", "-r", "-z", "--name-only", treeish, "--", FOLDER]));
}

/** A tree that holds no list. */
const NO_LIST = { paths: new Set(), strays: [], kept: true };

/**
 * The Over-cap list `treeish` holds, or null when it holds none. Its `paths` are a Set, from the
 * folder's entries or the one file's lines. Its `strays` are the folder's files that are neither an
 * entry nor the `.gitkeep`. `kept` is false when the folder lacks its `.gitkeep`.
 */
function listAt(treeish) {
  const names = folderAt(treeish);
  if (names.length > 0) {
    const entries = names.filter((name) => name.endsWith(ENTRY));
    return {
      paths: new Set(entries.map((name) => name.slice(FOLDER.length, -ENTRY.length))),
      strays: names.filter((name) => !name.endsWith(ENTRY) && name !== KEEP),
      kept: names.includes(KEEP),
    };
  }
  const list = blobAt(treeish, LIST);
  return list === null ? null : { ...NO_LIST, paths: new Set(list.split("\n").map((line) => line.replace(/\r$/, "")).filter(Boolean)) };
}

const isObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);

/** The guides `treeish`'s `.size-cap.json` names, by kind; none when it holds no such file. */
function guidesAt(treeish) {
  const text = blobAt(treeish, SETTINGS);
  if (text === null) return {};
  let settings;
  try {
    settings = JSON.parse(text);
  } catch (error) {
    throw new CannotRun(`${SETTINGS} is not JSON (${error.message})`);
  }
  const guides = isObject(settings) && "guides" in settings ? settings.guides : {};
  const isGuide = ([kind, guide]) => Object.hasOwn(RECIPES, kind) && typeof guide === "string" && guide !== "";
  if (!isObject(settings) || Object.keys(settings).some((key) => key !== "guides") || !isObject(guides) || !Object.entries(guides).every(isGuide)) {
    throw new CannotRun(`${SETTINGS} holds ${SETTINGS_SHAPE}, each kind one of ${Object.keys(RECIPES).join(", ")}`);
  }
  return guides;
}

/**
 * The paths of the list `ref` holds, else of the last its history held (before the commit that
 * deleted it), else null.
 */
function lastPathsAt(ref) {
  const list = listAt(ref);
  if (list || !isCommit(ref)) return list?.paths ?? null;
  const deleting = git(["log", "-1", "--format=%H", ref, "--", LIST]).toString("utf8").trim();
  return deleting ? (listAt(`${deleting}^`)?.paths ?? null) : null;
}


/**
 * Every refusal, sorted by path. `list` is what `listAt` gives. `before` is the Set of paths it is
 * compared with, or null when no entry counts as added. `judges(path)` says whether to judge an
 * entry's path, or a file of the folder, or the folder itself (FOLDER). The refusals:
 * - each `judged` file that `list` lacks, with its kind's guide from `guides`;
 * - each of the `badMarks`;
 * - each judged stray of the folder, and its missing `.gitkeep` when the folder is judged;
 * - each entry that `before` lacks;
 * - each judged entry whose file is not among the `big` ones.
 */
function refusalsOf({ big, judged, badMarks }, guides, list, before, judges) {
  const refusals = judged.filter((file) => !list.paths.has(file.path)).map((file) => ({ path: file.path, text: sizeRefusal(file, guides) }));
  for (const { path, mark } of badMarks) refusals.push({ path, text: `size cap: ${path}: its mark ${mark === "set" ? CAP_MARK : `${CAP_MARK}=${mark}`} ${BAD_MARK}\n` });
  for (const path of list.strays.filter(judges)) refusals.push({ path, text: `size cap: ${path}: ${NOT_AN_ENTRY}\n` });
  if (!list.kept && judges(FOLDER)) refusals.push({ path: KEEP, text: `size cap: ${KEEP}: ${NO_KEEP}\n` });
  for (const path of list.paths) {
    if (before && !before.has(path)) refusals.push({ path, text: `size cap: ${path}: ${ADDED_ENTRY}\n` });
    else if (judges(path) && !big.has(path)) refusals.push({ path, text: `size cap: ${path}: ${STALE_ENTRY}\n` });
  }
  return refusals.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/**
 * A pre-commit hook's call: the files the commit adds or modifies, and each whose line it removes
 * from the list; the staged list's added lines against its parents', and its lines whose files the
 * commit touches.
 */
function stagedRefusals() {
  const run = (args) => git(args).toString("utf8");
  const before = parentLines(run, lastPathsAt);
  const list = listAt("") ?? NO_LIST;
  const touched = ownChanges(run);
  const touchesFolder = [...touched.keys()].some((path) => path.startsWith(FOLDER));
  const unlisted = new Set([...(before ?? [])].filter((path) => !list.paths.has(path)));
  const files = stagedFiles().filter((file) => /^[AMT]$/.test(touched.get(file.path)) || unlisted.has(file.path));
  const judges = (path) => touched.has(path) || (path === FOLDER && touchesFolder);
  return { refusals: refusalsOf(overCap(files, ["--cached"]), guidesAt(""), list, before, judges), judged: files.length };
}

/** CI's call: every file HEAD tracks and every line of its list, the list against `base`'s when given. */
function treeRefusals(base) {
  if (base !== undefined && !isCommit(base)) throw new CannotRun(`--base ${base} names no commit in this repo`);
  const files = committedFiles("HEAD");
  const list = listAt("HEAD") ?? NO_LIST;
  const before = base === undefined ? null : lastPathsAt(base);
  return { refusals: refusalsOf(overCap(files, ["--source", "HEAD"]), guidesAt("HEAD"), list, before, () => true), judged: files.length };
}

const plural = (count, word) => `${count} ${word}${count === 1 ? "" : "s"}`;

/**
 * Writes the list from the staged tree, the one the commit that installs the check lands: the
 * folder's `.gitkeep`, and an entry for each judged file over the cap. It replaces the list that
 * the working tree held.
 */
function writeList() {
  const root = git(["rev-parse", "--show-toplevel"]).toString("utf8").trim();
  const paths = overCap(stagedFiles(), ["--cached"]).judged.map((file) => file.path);
  rmSync(join(root, LIST), { recursive: true, force: true });
  for (const file of [KEEP, ...paths.map((path) => `${FOLDER}${path}${ENTRY}`)]) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), "");
  }
  process.stdout.write(`size cap: wrote ${LIST}/, ${plural(paths.length, "file")} over the cap\n`);
}

function main(argv) {
  let staged = false;
  let base;
  let write = false;
  for (let at = 0; at < argv.length; at++) {
    if (argv[at] === "--staged") staged = true;
    else if (argv[at] === "--write-list") write = true;
    else if (argv[at] === "--base") {
      if (at + 1 === argv.length) {
        process.stderr.write("size cap: --base needs a ref\n");
        return 2;
      }
      base = argv[++at];
    } else {
      process.stderr.write(`size cap: unknown option ${argv[at]}\n`);
      return 2;
    }
  }
  if (staged + write + (base !== undefined) > 1) {
    process.stderr.write("size cap: --staged, --base and --write-list each run alone\n");
    return 2;
  }
  try {
    if (write) {
      writeList();
      return 0;
    }
    const { refusals, judged } = staged ? stagedRefusals() : treeRefusals(base);
    process.stdout.write(refusals.map((refusal) => `${refusal.text}\n`).join(""));
    process.stdout.write(
      refusals.length > 0
        ? `size cap: ${plural(refusals.length, "refusal")}\n`
        : `size cap: no file over the cap outside the Over-cap list (${plural(judged, "file")} judged)\n`,
    );
    return refusals.length > 0 ? 1 : 0;
  } catch (error) {
    if (!(error instanceof CannotRun)) throw error;
    process.stderr.write(`size cap: ${error.message}\n`);
    return 2;
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));
