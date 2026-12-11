#!/usr/bin/env node
// The Size cap: a hand-written file holds at most 5,000 tokens, counted as its bytes / 4, so
// 20,000 bytes (a file at exactly 20,000 passes). It is the first rule of the Ratchet module
// (ratchet/ratchet.mjs, spec pacms-workspace#4728), so it refuses only a break that the change brings:
//
//   - A file over the cap on the merge-base passes, also when it grows. A file that crosses the cap is
//     refused, with its size on the merge-base. A file fixed and then grown back over the cap is
//     refused, since the merge-base has it under the cap.
//   - A new exemption mark is a break of its own: which marks, and when one is new, marks.mjs.
//
// No list of breaks lives in a repo: the merge-base holds the known ones.
//
// A `size-cap=<bytes>` mark in the repo's `.gitattributes` narrows the cap of each file it matches
// to that whole number under 20,000 (`/CLAUDE.md size-cap=10000`, for a resident file every session
// loads). A new narrowing tightens the rule, so a file that only the narrower cap puts over, no bigger
// than its merge-base holds it, is admitted in that commit, and holds as a known break after it.
//
//   node size-cap.mjs --staged         a pre-commit hook's call: the index against HEAD, and in a
//                                      merge against each parent (ratchet/trees.mjs)
//   node size-cap.mjs [--base <ref>]   CI's call: HEAD against its merge-base with <ref>, a pull
//                                      request's base or a push's previous tip; with no --base,
//                                      against HEAD's parents
//
// Exits 1 printing every refusal, 0 otherwise, 2 when it cannot run (git fails, --base names no
// commit, or the repo's `.size-cap.json` is broken).
//
// What is judged: every tracked text file, measured as its blob, at pre-commit the staged one, never
// the working-tree file another session may be editing; unless the tree's `.gitattributes` marks it
// `linguist-generated` or `linguist-vendored`, or git treats it as binary. No list of extensions: one
// lets through every hand-written kind it forgets.
//
// A refusal's text and its recipes: size-refusal.mjs. The recipes name no repo's files. A repo that
// writes down how a kind of file stays small says where in its own `.size-cap.json`, read from the
// judged tree: `{ "guides": { "resident": "docs/rules.md" } }` prints "This repo's guide:
// docs/rules.md." under each resident file's recipe. A kind it does not know, or a guide that is not
// text, stops the check, so a typo never silently drops a guide.

import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { judgeTrees } from "../ratchet/ratchet.mjs";
import { attributesOf, blobsOf, CannotRun, changeAndBases, filesOf, textAt } from "../ratchet/trees.mjs";
import { CAP_BYTES, CAP_MARK, capOf, markRules, onBases } from "./marks.mjs";
import { grouped, RECIPES, sizeFix, sizeOf } from "./size-refusal.mjs";

// Plain JSON, never JSONC: a caller's test harness copies this file and its relative imports only,
// so it imports no parser.
const SETTINGS = ".size-cap.json";

export const SETTINGS_SHAPE = '{ "guides": { "<kind>": "<where this repo says how such a file stays small>" } }';

// git's own test for binary content, buffer_is_binary(): a NUL in the first 8,000 bytes.
const BINARY_PROBE_BYTES = 8_000;

const isSet = (value) => value === "set" || value === "true";

/**
 * What the Size cap reads of `tree`: `files`, a Map from each regular file's path to `{ path, sha,
 * bytes, cap, narrowedBy? }`, its cap read from the tree's own marks; `marks`, each file's marks;
 * `exempt(path)`, whether a mark takes a file out of the cap's judging; `over`, a Map from the path
 * of each judged file over its cap to that file; and `text(file)`, a file's text.
 */
export function readTree(tree) {
  const listed = filesOf(tree);
  const marks = attributesOf(
    tree,
    listed.map((file) => file.path),
    [CAP_MARK, "linguist-generated", "linguist-vendored", "diff"],
  );
  const files = new Map(
    listed.map((file) => {
      const cap = capOf(marks.get(file.path)[CAP_MARK]);
      return [file.path, { ...file, cap, ...(cap < CAP_BYTES && { narrowedBy: CAP_MARK }) }];
    }),
  );
  const exempt = (path) => {
    const mark = marks.get(path) ?? {};
    return isSet(mark["linguist-generated"]) || isSet(mark["linguist-vendored"]) || mark.diff === "unset";
  };
  const big = [...files.values()].filter((file) => file.bytes > file.cap && !exempt(file.path));
  const blobs = blobsOf(big.map((file) => file.sha));
  const text = big.filter((file, at) => !blobs[at].subarray(0, BINARY_PROBE_BYTES).includes(0));
  const textOf = (file) => blobsOf([file.sha])[0].toString("utf8");
  return { tree, files, marks, exempt, over: new Map(text.map((file) => [file.path, file])), text: textOf };
}

const isObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);

/** The guides `tree`'s `.size-cap.json` names, by kind; none when it holds no such file. */
function guidesAt(tree) {
  const text = textAt(tree, SETTINGS);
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
 * The rule of a file over its cap: its breaks are the files over their cap. A new one is admitted only
 * when the change narrows its cap and leaves it no bigger than a merge-base holds it.
 */
function overCapRule(change, bases, guides) {
  return {
    name: "size cap",
    kind: "exact",
    breaks: (reading) => new Map([...reading.over.values()].map((file) => [file.path, sizeOf(file)])),
    fix: (path) => sizeFix(change.over.get(path), guides),
    onBase: (path) => {
      const [file] = onBases(bases, path);
      return file ? `${grouped(file.bytes)} bytes` : "no such file";
    },
    tightens: (path) => {
      const file = change.over.get(path);
      return onBases(bases, path).some((before) => file.cap < before.cap && file.bytes <= before.bytes);
    },
  };
}

const plural = (count, word) => `${count} ${word}${count === 1 ? "" : "s"}`;

// The start of a Failing item's line, in the one form a Merge queue reads (the PACMS umbrella's
// scripts/check-plan/failing-items.mjs).
export const FAILING_ITEM_PREFIX = "::failing-item::";

/**
 * The Failing item of the refused break `id` of the value `value`: a `file` item of the rule `size
 * cap`. A break's id is its file's path, or the path, `: ` and what of the file breaks the rule (its
 * cap, its mark, an exemption line).
 */
function itemOf({ id, value }) {
  const at = id.indexOf(": ");
  const file = at === -1 ? id : id.slice(0, at);
  return { kind: "file", file, name: "size cap", message: at === -1 ? value : `${id.slice(at + 2)}: ${value}` };
}

/**
 * The Size cap's judgment of `change` against `bases`, each the trees.mjs tree: `{ pass, out, items }`.
 * `items` holds a Failing item's line for each refusal.
 */
export function sizeCap({ change: changeTree, bases: baseTrees }) {
  const change = readTree(changeTree);
  const bases = baseTrees.map(readTree);
  const guides = guidesAt(changeTree);
  const judged = judgeTrees([overCapRule(change, bases, guides), ...markRules(bases)], { change, bases });
  const refused = judged.reduce((sum, { refused: each }) => sum + each.length, 0);
  const against = baseTrees.length > 0 ? `the merge-base ${baseTrees.map((tree) => tree.name).join(" and ")}` : "no merge-base";
  const summary =
    refused > 0
      ? `size cap: ${plural(refused, "refusal")}\n`
      : `size cap: no new break against ${against} (${plural(change.files.size, "file")} judged)\n`;
  const items = judged.flatMap(({ refused: each }) => each.map((refusal) => `${FAILING_ITEM_PREFIX}${JSON.stringify(itemOf(refusal))}\n`)).join("");
  return { pass: refused === 0, out: judged.flatMap(({ lines }) => lines.map((line) => `${line}\n`)).join("") + summary, items };
}

function main(argv) {
  let staged = false;
  let base;
  for (let at = 0; at < argv.length; at++) {
    if (argv[at] === "--staged") staged = true;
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
  if (staged && base !== undefined) {
    process.stderr.write("size cap: --staged and --base each run alone\n");
    return 2;
  }
  try {
    const { pass, out, items } = sizeCap(changeAndBases({ staged, base }));
    process.stdout.write(out + items);
    return pass ? 0 : 1;
  } catch (error) {
    if (!(error instanceof CannotRun)) throw error;
    process.stderr.write(`size cap: ${error.message}\n`);
    return 2;
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));
