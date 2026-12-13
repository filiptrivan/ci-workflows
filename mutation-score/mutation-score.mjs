#!/usr/bin/env node
// The Mutation score: a measured rule of the Ratchet module (ratchet/readings.mjs; spec
// pacms-workspace#4728, ticket pacms-workspace#4740; umbrella ADR 0317 decision 5). Each Test cleanup
// area's score is judged against the stored reading of the Base branch, which only the Merge queue
// writes. A score that falls is a break. A fall passes only when the commit that changes the area's
// score file has a `Ratchet-back: <reason>` trailer and its diff changes or deletes a test: a review
// that deletes a bad test lands, and nothing else lowers a score. One trailer never lowers the score
// that another commit lowered. A test of any area counts: a JavaScript area names no tests, so no test
// maps to one area.
//
// The Mutation hold (umbrella ADR 0246) stops only the measured runs. This check reads no measured
// score, only the scores a tree holds, so the hold changes nothing here.
//
// The scores it judges come from two places:
// - A change's tree: each `mutation-scores/<area>.json` with a `score`, the scores an area ticket
//   checks in. An area the reading holds and the tree lost fell to no score. This file's CLI.
// - A measured run: the nightly ratchet's (umbrella scripts/mutation-score/ratchet.mjs), through
//   `judgeScores`. Load moves Mutants between killed and timeout, so a measured run's lower score is a
//   fall only with a lower killed-only score too, or with a Mutant that the last run killed and that now
//   survives (`fell`). A score in a tree is written by hand, so any lower number is a fall.
//
//   node mutation-score.mjs --repo <name> --staged --message-file <file>   the commit-msg hook's call
//   node mutation-score.mjs --repo <name> --base <ref>                     the push's and the Merge queue's call
//   node mutation-score.mjs --repo <name>                                  HEAD against its first parent
//
// `--repo` names the repo in the store (umbrella, pa-cms). With no stored reading, as on a laptop or in
// GitHub's CI, it passes and says so (readings.mjs `judgeReading`). Exits 1 when it refuses, 0 when it
// passes, 2 when it cannot run.

import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { FAILING_ITEM_PREFIX, plural } from "../ratchet/cli.mjs";
import { ownChanges } from "../own-changes/own-changes.mjs";
import { baseReading, judgeReading } from "../ratchet/readings.mjs";
import { CannotRun, changeAndBases, git, pathsUnder, textAt } from "../ratchet/trees.mjs";

/** The folder of a repo's checked-in scores, one `<area>.json` for each area. */
export const SCORES = "mutation-scores/";

/** The trailer that lets a score fall. */
export const TRAILER = "Ratchet-back";

/** The check's name, in its lines and in the Load record. */
export const NAME = "mutation score";

/**
 * Whether `path` is a test file: a node, Vitest, Karma or Python test by its name, a .NET test by its
 * project (`PACMS.Tests/`, `PACMS.IntegrationTests/`) or its name, or a file under a `test`, `tests` or
 * `__tests__` folder.
 */
export function isTestPath(path) {
  const parts = path.split("/");
  const name = parts.at(-1);
  if (/\.(test|spec)\.[cm]?[jt]sx?$/.test(name) || /^test_.*\.py$|_test\.py$/.test(name) || /Tests?\.cs$/.test(name)) return true;
  return parts.slice(0, -1).some((folder) => /Tests$/.test(folder) || ["test", "tests", "__tests__"].includes(folder));
}

/**
 * The reason of the `Ratchet-back:` trailer of the commit message `message`, or null. A trailer is a
 * line of the message's last paragraph, its key in any case, as git reads one; an empty reason is none.
 * A `#` line is a comment, which git strips from a message that the commit-msg hook still sees.
 */
export function ratchetBackOf(message) {
  const paragraphs = message
    .split("\n")
    .filter((line) => !line.startsWith("#"))
    .join("\n")
    .trim()
    .split(/\n\s*\n/);
  if (paragraphs.length < 2) return null;
  const line = paragraphs.at(-1).split("\n").find((each) => each.toLowerCase().startsWith(`${TRAILER.toLowerCase()}:`));
  const reason = line?.slice(TRAILER.length + 1).trim();
  return reason ? reason : null;
}

/** git's letters that change or delete a file: not A, an added file. */
const CHANGES = /^[MDT]/;

/** The score file of `area`. */
export const scoreFile = (area) => `${SCORES}${area}.json`;

/**
 * What lets the fall of `area` from `then` (its stored score) pass in `commits`, oldest first, each
 * `{ sha, message, changed, scores }`: `changed` holds `{ status, path }` each, git's letters with no
 * renames, and `scores` the scores of the commit's tree (scoresOf's). Each commit that changes the
 * area's score file and lowers it is one step of the fall. `{ admitted, trailered }`: `admitted` is
 * the last step, as `{ sha, reason, test }`, when every step has a `Ratchet-back:` trailer and changes
 * or deletes a test; else null. `trailered` is each step with the trailer and no such test, for the
 * refusal's words.
 */
export function ratchetBack(commits, area, then) {
  const trailered = [];
  let before = then;
  let admitted = null;
  for (const { sha, message, changed, scores } of commits) {
    if (!changed.some(({ path }) => path === scoreFile(area))) continue;
    const now = scores[area] ?? { score: null, killedOnlyScore: null };
    const step = fell(now, before);
    before = now;
    if (!step) continue;
    const reason = ratchetBackOf(message);
    const test = changed.find(({ status, path }) => CHANGES.test(status) && isTestPath(path))?.path;
    if (!reason || !test) {
      if (reason) trailered.push(sha);
      return { admitted: null, trailered };
    }
    admitted = { sha, reason, test };
  }
  return { admitted, trailered };
}

/**
 * Whether the score `now` fell from the stored `then`, each `{ score, killedOnlyScore }`; a measured
 * run's `now` also has `newlySurvived`, how many Mutants that its last run killed now survive (the
 * header says why). No stored score never falls. A tree's area with no score fell; a measured run with
 * no Mutant did not.
 */
export function fell(now, then) {
  if (typeof then?.score !== "number") return false;
  const measured = typeof now?.newlySurvived === "number";
  if (typeof now?.score !== "number") return !measured;
  const lowerKilled = typeof then.killedOnlyScore === "number" && !(now.killedOnlyScore >= then.killedOnlyScore);
  if (!measured) return now.score < then.score || lowerKilled;
  if (now.score >= then.score) return false;
  return typeof then.killedOnlyScore !== "number" || lowerKilled || now.newlySurvived > 0;
}

/** A score in words: `61.2 % (killed only 58 %)`, or `no score`. */
export const scoreWords = (score) => (typeof score?.score === "number" ? `${score.score} % (killed only ${score.killedOnlyScore ?? "no"} %)` : "no score");

/** The fix text of a fall, `trailered` the commits that change its score file and whose trailer counted for nothing (ratchetBack's). */
export function fixText(trailered) {
  const why = trailered.length
    ? `\nThe ${TRAILER}: trailer of ${trailered.map((sha) => sha.slice(0, 12)).join(", ")} does not count: that commit changes or deletes no test.\n`
    : "";
  return (
    "A Mutation score falls only when a test goes or changes on purpose (umbrella ADR 0317 decision 5).\n" +
    "Raise the score back: write the tests that kill the Mutants your change lets survive, and keep the\n" +
    "score. Or, when your change deletes or changes a bad test, give the commit that changes both\n" +
    "that test and the area's score file the trailer\n" +
    `\`${TRAILER}: <why the test goes>\`.` +
    why
  );
}

/**
 * The judgment of the Mutation score on the change's `scores` (`{ <area>: { score, killedOnlyScore,
 * newlySurvived? } }`), against `stored` (readings.mjs `storedReading`'s), with the change's `commits`
 * (ratchetBack's): `{ pass, lines, refused, admitted }`, as readings.mjs `judgeReading` gives it.
 */
export function judgeScores({ stored, scores, commits = [] }) {
  const rule = {
    name: NAME,
    kind: "measured",
    breaks: (run, reading) => new Map(Object.entries(run).filter(([area, now]) => fell(now, reading.scores?.[area])).map(([area, now]) => [area, scoreWords(now)])),
    onBase: (area, reading) => scoreWords(reading.scores?.[area]),
    admits: (area) => {
      const { admitted } = ratchetBack(commits, area, stored.reading.scores?.[area]);
      return admitted ? `${admitted.sha.slice(0, 12)} has the trailer ${TRAILER}: ${admitted.reason}, and changes or deletes the test ${admitted.test}` : null;
    },
    fix: (area) => fixText(ratchetBack(commits, area, stored.reading.scores?.[area]).trailered),
  };
  return judgeReading(rule, { stored, run: scores });
}

/** Each area's score in `tree` (trees.mjs's): `{ <area>: { score, killedOnlyScore } }`. A file with no score, or no JSON, is no area. */
export function scoresOf(tree) {
  const scores = {};
  for (const path of pathsUnder(tree, SCORES)) {
    const area = path.slice(SCORES.length);
    if (area.includes("/") || !area.endsWith(".json")) continue;
    let entry;
    try {
      entry = JSON.parse(textAt(tree, path) ?? "");
    } catch {
      continue;
    }
    if (typeof entry?.score === "number") scores[area.slice(0, -".json".length)] = { score: entry.score, killedOnlyScore: entry.killedOnlyScore ?? null };
  }
  return scores;
}

const gitText = (args) => git(args).toString("utf8");

/** The changed paths of git's `--name-status -z --no-renames` output: `{ status, path }` each. */
function namesAndStatuses(text) {
  const fields = text.split("\0").filter(Boolean);
  const changed = [];
  for (let at = 0; at + 1 < fields.length; at += 2) changed.push({ status: fields[at], path: fields[at + 1] });
  return changed;
}

/**
 * The commits of the change in `{ change, bases }` (trees.mjs `changeAndBases`), oldest first, in
 * ratchetBack's shape; `message` the index's message. The index's own changes are own-changes.mjs's: in a merge, only what
 * neither parent holds. With no rename detection, a renamed test shows as deleted, which counts.
 */
function commitsOf({ change, bases }, message) {
  if (change.ref === null) {
    const changed = [...ownChanges(gitText)].map(([path, status]) => ({ status, path }));
    return [{ sha: "the commit being written", message, changed, scores: scoresOf(change) }];
  }
  const base = bases[0]?.ref;
  const range = base ? [`${base}..${change.ref}`] : [change.ref];
  return gitText(["rev-list", ...range])
    .split("\n")
    .filter(Boolean)
    .reverse()
    .map((sha) => {
      const changed = namesAndStatuses(gitText(["diff-tree", "-r", "--root", "--no-commit-id", "--name-status", "-z", "--no-renames", sha]));
      const scores = changed.some(({ path }) => path.startsWith(SCORES)) ? scoresOf({ ref: sha, name: sha.slice(0, 12) }) : {};
      return { sha, message: gitText(["log", "-1", "--format=%B", sha]), changed, scores };
    });
}

/**
 * The check's judgment of the change in `trees` for the repo `repo`, its commit message `message` when
 * the change is the index: `{ pass, out }`. `read(repo, commit)` gives the stored reading of a commit
 * (readings.mjs `baseReading`). An area that the reading holds and the change's tree lacks counts as
 * no score.
 */
export function mutationScore({ repo, trees, message = "", read = baseReading }) {
  const base = trees.bases[0]?.ref;
  const stored = base ? read(repo, base) : { reading: null, commit: null, line: `read no ${repo} reading: the change has no merge-base` };
  const scores = scoresOf(trees.change);
  for (const area of Object.keys(stored.reading?.scores ?? {})) scores[area] ??= { score: null, killedOnlyScore: null };
  const { pass, lines, refused } = judgeScores({ stored, scores, commits: stored.reading ? commitsOf(trees, message) : [] });
  const summary = pass ? `${NAME}: no score fell against ${trees.change.name}'s merge-base\n` : `${NAME}: ${plural(refused.length, "fall")}\n`;
  return { pass, out: lines.map((line) => `${line}\n`).join("") + refused.map(itemLine).join("") + summary };
}

/**
 * The Failing item's line of the refused fall `{ id, value }`, in the one form a Merge queue reads (the
 * PACMS umbrella's scripts/check-plan/failing-items.mjs): a file item, the area's score file.
 */
const itemLine = ({ id, value }) => `${FAILING_ITEM_PREFIX}${JSON.stringify({ kind: "file", file: `${SCORES}${id}.json`, name: NAME, message: value })}\n`;

/** The run of the check on the options `argv`: its exit code (the header). */
export function main(argv) {
  const stop = (why) => {
    process.stderr.write(`${NAME}: ${why}\n`);
    return 2;
  };
  const options = { staged: false };
  for (let at = 0; at < argv.length; at++) {
    const flag = argv[at];
    if (flag === "--staged") options.staged = true;
    else if (["--base", "--repo", "--message-file"].includes(flag)) {
      if (at + 1 === argv.length) return stop(`${flag} needs a value`);
      options[flag.slice(2)] = argv[++at];
    } else return stop(`unknown option ${flag}`);
  }
  if (!options.repo) return stop("--repo <name> names the repo in the store (umbrella, pa-cms)");
  if (options.staged !== (options["message-file"] !== undefined)) return stop("--staged and --message-file go together: the commit-msg hook gives both");
  if (options.staged && options.base !== undefined) return stop("--staged and --base each run alone");
  try {
    const message = options.staged ? readFileSync(options["message-file"], "utf8") : "";
    const { pass, out } = mutationScore({ repo: options.repo, trees: changeAndBases(options), message });
    process.stdout.write(out);
    return pass ? 0 : 1;
  } catch (error) {
    if (!(error instanceof CannotRun) && error.code !== "ENOENT") throw error;
    return stop(error.message);
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));
