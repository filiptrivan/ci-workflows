#!/usr/bin/env node
// No new plans: a design session ends in ADRs and its spec, so nothing new starts under docs/plans/
// (umbrella ADR 0154). It is a rule of the Ratchet module (ratchet/ratchet.mjs, spec
// pacms-workspace#4728), so it refuses only a plan that the change brings: the plans of the merge-base
// stay, and may still be edited, split or deleted. A plan deleted and then added back is new. No list
// of plans lives in a repo: the merge-base holds the known ones.
//
// A plan is a path under docs/plans/ up to its first `/`, without `.md`: one plan covers a file, the
// folder a split moved its sections into, and every file in that folder.
//
//   node no-new-plans.mjs --staged         a pre-commit hook's call: the index against HEAD, and in a
//                                          merge against each parent (ratchet/trees.mjs)
//   node no-new-plans.mjs [--base <ref>]   CI's call: HEAD against its merge-base with <ref>, a pull
//                                          request's base or a push's previous tip; with no --base,
//                                          against HEAD's parents
//
// Exits 1 printing every refusal, 0 otherwise, 2 when it cannot run (git fails, or --base names no
// commit).

import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { judgeTrees } from "../ratchet/ratchet.mjs";
import { CannotRun, changeAndBases, pathsUnder } from "../ratchet/trees.mjs";

const PLANS = "docs/plans/";

/** The fix text of a refusal. */
export const NEW_PLAN =
  "A design session writes no plan: a decision goes in an ADR with its rejected options and the numbers\n" +
  "behind it, what to build in the spec issue, a reason in a comment on its code, and a dated\n" +
  "measurement worth reading again in docs/audits/ (umbrella ADR 0154).";

const plural = (count, word) => `${count} ${word}${count === 1 ? "" : "s"}`;

/** The plans of `tree`: a Map from each plan's id, `docs/plans/<name>`, to the files it holds. */
function plansOf(tree) {
  const plans = new Map();
  for (const path of pathsUnder(tree, PLANS)) {
    const id = PLANS + path.slice(PLANS.length).split("/")[0].replace(/\.md$/, "");
    plans.set(id, [...(plans.get(id) ?? []), path]);
  }
  return plans;
}

/** The rule: its breaks are the plans of a tree. */
const RULE = {
  name: "no new plans",
  kind: "exact",
  breaks: (tree) => new Map([...plansOf(tree)].map(([id, files]) => [id, `a plan of ${plural(files.length, "file")} (${files.join(", ")})`])),
  fix: () => NEW_PLAN,
  onBase: () => "no such plan",
};

/** The check's judgment of `change` against `bases`, each the trees.mjs tree: `{ pass, out }`. */
export function noNewPlans({ change, bases }) {
  const [{ pass, lines, refused }] = judgeTrees([RULE], { change, bases });
  const against = bases.length > 0 ? `the merge-base ${bases.map((tree) => tree.name).join(" and ")}` : "no merge-base";
  const summary = pass ? `no new plans: no new plan against ${against}\n` : `no new plans: ${plural(refused.length, "refusal")}\n`;
  return { pass, out: lines.map((line) => `${line}\n`).join("") + summary };
}

function main(argv) {
  const staged = argv.length === 1 && argv[0] === "--staged";
  const base = argv.length === 2 && argv[0] === "--base" ? argv[1] : undefined;
  if (argv.length > 0 && !staged && base === undefined) {
    process.stderr.write("no new plans: usage: no-new-plans.mjs --staged | --base <ref> | (no option)\n");
    return 2;
  }
  try {
    const { pass, out } = noNewPlans(changeAndBases({ staged, base }));
    process.stdout.write(out);
    return pass ? 0 : 1;
  } catch (error) {
    if (!(error instanceof CannotRun)) throw error;
    process.stderr.write(`no new plans: ${error.message}\n`);
    return 2;
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));
