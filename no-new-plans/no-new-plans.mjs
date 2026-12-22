#!/usr/bin/env node
// No new plans: a design session ends in ADRs and its spec, so nothing new starts under docs/plans/
// (umbrella ADR 0154). It is a rule of the Ratchet module (ratchet/ratchet.mjs, spec
// pacms-workspace#4728). So it refuses only a plan that the change brings. A plan of the merge-base
// stays, and a change may still edit, split or delete it. A plan deleted and then added back is new.
// No list of plans lives in a repo: the merge-base holds the known plans.
//
// A plan is a path under docs/plans/ up to its first `/`, without `.md`: one plan covers a file, the
// folder a split moved its sections into, and every file in that folder.
//
//   node no-new-plans.mjs --staged | --base <ref> | (no option)
//
// What each call judges, and the exit codes: ratchet/cli.mjs.

import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { against, plural, ratchetMain } from "../ratchet/cli.mjs";
import { breaksOf, judgeTrees } from "../ratchet/ratchet.mjs";
import { pathsUnder } from "../ratchet/trees.mjs";

const PLANS = "docs/plans/";

/** The fix text of a refusal. */
export const NEW_PLAN =
  "A design session writes no plan: a decision goes in an ADR with its rejected options and the numbers\n" +
  "behind it, what to build in the spec issue, a reason in a comment on its code, and a dated\n" +
  "measurement worth reading again in docs/audits/ (umbrella ADR 0154).";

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

/** The breaks of No new plans on `tree` (ratchet/ratchet.mjs `breaksOf`): its plans, each in its files, with no size. */
export function breaksOn(tree) {
  const plans = plansOf(tree);
  return breaksOf([RULE], tree, (id) => ({ paths: plans.get(id), bytes: 0 }));
}

/** The check's judgment of `change` against `bases`, each the trees.mjs tree: `{ pass, out, refused }`. */
export function noNewPlans({ change, bases }) {
  const [{ pass, lines, refused }] = judgeTrees([RULE], { change, bases });
  const summary = pass ? `no new plans: no new plan against ${against(bases)}\n` : `no new plans: ${plural(refused.length, "refusal")}\n`;
  return { pass, out: lines.map((line) => `${line}\n`).join("") + summary, refused };
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = ratchetMain("no new plans", process.argv.slice(2), noNewPlans);
