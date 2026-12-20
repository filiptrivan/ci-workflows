// Which of a repo's Pre-push checks a moment runs. It reads the repo's check manifest
// (`.pre-push-checks.json`; its format: umbrella scripts/deploy-watch/pre-push-check-manifest.mjs)
// and the paths the moment changes. The hooks, the Merge command and the push all ask it, so they
// cannot disagree (spec pacms-workspace#1685, ticket pacms-workspace#1692). It lives here, since
// each repo's hooks already reach this clone beside the umbrella. A hook that finds no clone runs
// the fast checks its paths reach, as a commit does.

// The moments: a commit, a merge commit included, the Merge command's hand-over (umbrella ADR 0385
// decision 3; ticket pacms-workspace#5584), and a push.
export const MOMENTS = ["commit", "hand-over", "push"];

// Whether a check runs at a moment, by the manifest's `fast` and `handOver`. Every commit runs only
// the fast checks: a person's commit, a factory session's commit and a merge commit (umbrella ADR
// 0385 decision 7). The Merge replay check lets a merge change only its conflicted lines. So a
// slow check at a commit refused a merge that needs its fix in a later commit (pacms-workspace#5586).
// A hand-over runs the checks marked `handOver`. A push runs every check.
// The pre-push hooks of pa-cms and pa-storefront are not a moment: they run the fast checks too.
const RUNS = {
  commit: ({ fast }) => fast === true,
  "hand-over": ({ handOver }) => handOver === true,
  push: () => true,
};

function mustBeMoment(moment) {
  if (!MOMENTS.includes(moment)) throw new Error(`no moment ${moment}; the moments are ${MOMENTS.join(", ")}`);
}

/**
 * The command `check` runs at `moment`: the one its `commands` names for the moment (`commit`,
 * `hand-over`, `push`), else its `command`, the same at every moment. A row
 * marked `handOver` with no hand-over command runs its push command, else its `command`, there; a
 * row not marked runs at no hand-over. A hand-over command may stand beside a `command`: it is the
 * hand-over's alone. It is null when the check does not run then. Throws on an unknown moment.
 */
export function commandAt(check, moment) {
  mustBeMoment(moment);
  if (moment === "hand-over") return check.handOver === true ? (check.commands?.["hand-over"] ?? check.commands?.push ?? check.command ?? null) : null;
  return check.commands?.[moment] ?? check.command ?? null;
}

const isPattern = (value) => {
  try {
    new RegExp(value);
    return typeof value === "string" && value !== "";
  } catch {
    return false;
  }
};

// A row's `writes` and hand-over command, refused when wrong, as the umbrella's reader refuses them
// (scripts/deploy-watch/pre-push-check-manifest.mjs). `writes` names the files its check writes, as
// patterns like those of `reaches`. The Merge command commits them (pacms-workspace#5587).
function mustBeRead({ name, writes, commands, handOver }) {
  if (writes !== undefined && (!Array.isArray(writes) || !writes.length || !writes.every(isPattern))) throw new Error(`check ${name}'s writes is no non-empty list of regular expressions`);
  if (commands?.["hand-over"] && handOver !== true) throw new Error(`check ${name} names a hand-over command, but is not marked "handOver": true`);
}

const reached = ({ reaches }, paths) => !reaches || paths.some((path) => reaches.some((pattern) => new RegExp(pattern).test(path)));

/**
 * The checks of `manifest` (`{ checks }`, parsed) that `moment` runs where `paths` changed, in the
 * manifest's order. Each is as written, with `command` set to its command at the moment. A check
 * with no `reaches` is reached by any paths. Throws on an unknown moment, and on a row that
 * `mustBeRead` refuses.
 */
export function checksAt(manifest, moment, paths) {
  mustBeMoment(moment);
  manifest.checks.forEach(mustBeRead);
  return manifest.checks
    .filter((check) => RUNS[moment](check) && reached(check, paths))
    .map((check) => ({ ...check, command: commandAt(check, moment) }))
    .filter(({ command }) => command !== null);
}
