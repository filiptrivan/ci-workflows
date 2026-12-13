// The CLI of each exact rule of the Ratchet module (ratchet.mjs): its options, which change it judges
// against which merge-bases (trees.mjs `changeAndBases`), and its exit code. A rule's own file gives
// only its judgment, so every rule takes the same three calls:
//
//   --staged          a pre-commit hook's call: the index against HEAD, and in a merge each parent
//   --base <ref>      CI's call: HEAD against its merge-base with <ref>
//   (no option)       CI's call with no base: HEAD against its parents
//
// Exits 1 when the judgment refuses, 0 when it passes, 2 when the check cannot run (a wrong option, a
// git that fails, a --base that names no commit, or a rule's own CannotRun).

import { CannotRun, changeAndBases } from "./trees.mjs";

/** `count` and `word`, with an s when the count is not 1. */
export const plural = (count, word) => `${count} ${word}${count === 1 ? "" : "s"}`;

/** The merge-bases `bases` in words, as a pass line names them. */
export const against = (bases) => (bases.length > 0 ? `the merge-base ${bases.map((tree) => tree.name).join(" and ")}` : "no merge-base");

// The start of a Failing item's line, in the one form a Merge queue reads (the PACMS umbrella's
// scripts/check-plan/failing-items.mjs).
export const FAILING_ITEM_PREFIX = "::failing-item::";

/**
 * The Failing item's line of the refused break `id` of the value `value`, a `file` item of the rule
 * `name`. A break's id is its file's path, or the path, `: ` and what of the file breaks the rule.
 */
export function breakItemLine(name, { id, value }) {
  const at = id.indexOf(": ");
  const item = at === -1 ? { kind: "file", file: id, name, message: value } : { kind: "file", file: id.slice(0, at), name, message: `${id.slice(at + 2)}: ${value}` };
  return `${FAILING_ITEM_PREFIX}${JSON.stringify(item)}\n`;
}

/**
 * The run of the rule `name` on the options `argv`: its exit code. `judgment({ change, bases })` gives
 * `{ pass, out, refused }`, `refused` each refused break as ratchet.mjs `judge` gives it. The run
 * prints `out`, then a Failing item's line for each refused break. Each error line opens with `name`.
 */
export function ratchetMain(name, argv, judgment) {
  const stop = (why) => {
    process.stderr.write(`${name}: ${why}\n`);
    return 2;
  };
  let staged = false;
  let base;
  for (let at = 0; at < argv.length; at++) {
    if (argv[at] === "--staged") staged = true;
    else if (argv[at] === "--base") {
      if (at + 1 === argv.length) return stop("--base needs a ref");
      base = argv[++at];
    } else return stop(`unknown option ${argv[at]}`);
  }
  if (staged && base !== undefined) return stop("--staged and --base each run alone");
  try {
    const { pass, out, refused } = judgment(changeAndBases({ staged, base }));
    process.stdout.write(out + refused.map((each) => breakItemLine(name, each)).join(""));
    return pass ? 0 : 1;
  } catch (error) {
    if (!(error instanceof CannotRun)) throw error;
    return stop(error.message);
  }
}
