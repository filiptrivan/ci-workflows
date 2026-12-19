// Which of a repo's Pre-push checks a moment runs. It reads the repo's check manifest
// (`.pre-push-checks.json`; its format: umbrella scripts/deploy-watch/pre-push-check-manifest.mjs)
// and the paths the moment changes. The hooks, the close step and the push all ask it, so they
// cannot disagree (spec pacms-workspace#1685, ticket pacms-workspace#1692). It lives here, since
// each repo's hooks already reach this clone beside the umbrella. A hook that finds no clone runs
// every check its paths reach: the safe side.

// The moments: a factory session's commit (PACMS_COMMIT_MOMENT=factory, which a Push subagent's
// commit sets too), any other session's commit, a ticket's close, the Merge command's hand-over
// (umbrella ADR 0385 decision 3; ticket pacms-workspace#5584), and a push.
export const MOMENTS = ["factory-commit", "commit", "close", "hand-over", "push"];

// Whether a check runs at a moment, by the manifest's `fast`, `hook` and `handOver`. A factory
// commit runs only the fast checks. Any other commit runs the fast checks and the `hook` checks, as
// pre-commit always did. A close runs the slow `hook` checks, since the landing push reads their
// markers. A hand-over runs the checks marked `handOver`. A push runs every check.
const RUNS = {
  "factory-commit": ({ fast }) => fast === true,
  commit: ({ fast, hook }) => fast === true || hook === true,
  close: ({ fast, hook }) => fast !== true && hook === true,
  "hand-over": ({ handOver }) => handOver === true,
  push: () => true,
};

function mustBeMoment(moment) {
  if (!MOMENTS.includes(moment)) throw new Error(`no moment ${moment}; the moments are ${MOMENTS.join(", ")}`);
}

/**
 * The command `check` runs at `moment`: the one its `commands` names for the moment (`commit` for
 * either commit, `close`, `hand-over`, `push`), else its `command`, the same at every moment. A row
 * marked `handOver` with no hand-over command runs its push command, else its `command`, there; a
 * row not marked runs at no hand-over. A hand-over command may stand beside a `command`: it is the
 * hand-over's alone. It is null when the check does not run then. Throws on an unknown moment.
 */
export function commandAt(check, moment) {
  mustBeMoment(moment);
  if (moment === "hand-over") return check.handOver === true ? (check.commands?.["hand-over"] ?? check.commands?.push ?? check.command ?? null) : null;
  return check.commands?.[moment.endsWith("commit") ? "commit" : moment] ?? check.command ?? null;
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
