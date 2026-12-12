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

/**
 * The run of the rule `name` on the options `argv`: its exit code. `judgment({ change, bases })` gives
 * `{ pass, out }`, and the run prints `out`. Each error line opens with `name`.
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
    const { pass, out } = judgment(changeAndBases({ staged, base }));
    process.stdout.write(out);
    return pass ? 0 : 1;
  } catch (error) {
    if (!(error instanceof CannotRun)) throw error;
    return stop(error.message);
  }
}
