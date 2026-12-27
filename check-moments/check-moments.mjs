// Which of a repo's Pre-push checks a Check place runs. It reads the repo's check manifest
// (`.pre-push-checks.json`; its format: umbrella scripts/deploy-watch/pre-push-check-manifest.mjs)
// and the paths the place changes. It lives here, since each repo's hooks already reach this clone
// beside the umbrella, and a lone clone has no umbrella. A hook that finds no clone runs the fast
// checks its paths reach, as a commit does. The umbrella's Check plan gives the same answer
// (umbrella scripts/check-plan/check-places.mjs; umbrella ADR 0334 decision 1), and an umbrella test holds
// the two equal (scripts/deploy-watch/own-manifest.fixtures.mjs).

// The places: a commit, a merge commit included; the Merge command's hand-over at a ticket's close;
// the Merge queue; and the Tip watch's nightly run. A commit runs each check by its `commit` bash,
// every other place by its `push` bash, but the close runs a slow check only by its `changeTests`
// bash: the tests of the changed files (umbrella ADR 0404 decision 1).
export const PLACES = ["commit", "close", "queue", "nightly"];

// Every commit runs only the fast checks (the manifest's `fast`): a person's commit, a factory
// session's commit and a merge commit (umbrella ADR 0385 decision 7). The Merge replay check lets a
// merge change only its conflicted lines. So a slow check at a commit refused a merge that needs its
// fix in a later commit (pacms-workspace#5586). The queue and the nightly run run each check that has
// a `push` bash. The umbrella's reader refuses a check with none, unless it names a Queue exception (umbrella
// ADR 0334 decision 2). The pre-push hooks of pa-cms and pa-storefront are not a place: they run the
// fast checks too.

function mustBePlace(place) {
  if (!PLACES.includes(place)) throw new Error(`no place ${place}; the places are ${PLACES.join(", ")}`);
}

/**
 * The command `check` runs at `place`, or null when it runs at none there: its `commands` bash for
 * the place (`commit` at a commit, `push` elsewhere), else its `command`, the same at every place.
 * A slow check runs at no commit, and at the close only by its `changeTests`. Throws on an unknown
 * place.
 */
export function commandAt(check, place) {
  mustBePlace(place);
  if (place === "close" && check.fast !== true) return check.changeTests ?? null;
  if (place !== "commit") return check.commands?.push ?? check.command ?? null;
  return check.fast === true ? (check.commands?.commit ?? check.command ?? null) : null;
}

/** The places `check` runs at, in PLACES' order. */
export const placesOf = (check) => PLACES.filter((place) => commandAt(check, place) !== null);

const isPattern = (value) => {
  try {
    new RegExp(value);
    return typeof value === "string" && value !== "";
  } catch {
    return false;
  }
};

// A row's `writes`, refused when wrong, as the umbrella's reader refuses it
// (scripts/deploy-watch/pre-push-check-manifest.mjs). `writes` names the files its check writes, as
// patterns like those of `reaches`. The Merge command commits them (pacms-workspace#5587).
function mustBeRead({ name, writes }) {
  if (writes !== undefined && (!Array.isArray(writes) || !writes.length || !writes.every(isPattern))) throw new Error(`check ${name}'s writes is no non-empty list of regular expressions`);
}

const reached = ({ reaches }, paths) => !reaches || paths.some((path) => reaches.some((pattern) => new RegExp(pattern).test(path)));

/**
 * The checks of `manifest` (`{ checks }`, parsed) that `place` runs where `paths` changed, in the
 * manifest's order. Each is as written, with `command` set to its command at the place. A check
 * with no `reaches` is reached by any paths. Throws on an unknown place, and on a row that
 * `mustBeRead` refuses.
 */
export function checksAt(manifest, place, paths) {
  mustBePlace(place);
  manifest.checks.forEach(mustBeRead);
  return manifest.checks
    .filter((check) => reached(check, paths))
    .map((check) => ({ ...check, command: commandAt(check, place) }))
    .filter(({ command }) => command !== null);
}
