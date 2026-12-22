// The stored readings of the Ratchet module (spec pacms-workspace#4728, ticket pacms-workspace#4733):
// what the measured kind of rule judges a change against. A reading is what one run of a Base branch
// commit measured. The Merge queue writes one after each landing (the umbrella's
// scripts/merge-queue/readings.mjs), and no session writes one: the store's folder belongs to the
// queue's account, and every other account may only read it.
//
// The store holds one file for each repo and commit, `<store>/<repo>/<commit>.json`. A newer reading
// of the same commit replaces the file, so the file is always the newest reading of its commit:
//
//   { repo, commit, measuredAt, source,
//     tests:  { "<test id>": seconds },   a node test's id is `<file> > <full name>`, a .NET test's its
//                                         fully qualified name
//     files:  { "<test file>": seconds }, where the run gave a time for each file only
//     lanes:  { "<lane>": seconds } }    each lane's wall time, of a green lane only
//
// The store also holds the gate's time: one file for each checks run of a Merge group, landed or not,
// `<store>/GATES_FOLDER/<startedAt>.json`, `{ startedAt, seconds, checks, suites }` (`gatesIn`; tickets
// pacms-workspace#4741 and #5679). The queue runs one group at a time, so its start names it. A file
// of the old form holds no `checks` and no `suites`.
//
// A measured rule reads the reading of the change's merge-base, or the newest one of its ancestors
// (`baseReading`), and `judgeReading` judges the change's run against it.

import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { judge } from "./ratchet.mjs";
import { CannotRun } from "./trees.mjs";

/**
 * The Factory box's copy of the store, which each tick of its Trigger alarm brings up to date from
 * the Merge queue over the network: the queue may run on another server (the umbrella's
 * scripts/merge-queue/kept-copy.mjs KEPT_READINGS_DIR; its ADR 0387 decision 4).
 */
export const KEPT_READINGS_DIR = "/home/factory/.local/state/agent-box/merge-queue/readings";

/** The store a measured rule reads: RATCHET_READINGS_DIR, which the queue's own checks set to its store, else the Factory box's copy. */
export const READINGS_DIR = process.env.RATCHET_READINGS_DIR ?? KEPT_READINGS_DIR;

/** The folder of the gate's times in a store. */
export const GATES_FOLDER = "gates";

/** The file of the reading of `commit` of `repo` in `store`. */
export const readingPath = (store, repo, commit) => join(store, repo, `${commit}.json`);

/**
 * How many ancestors a read walks back from the merge-base before it gives up. The walk counts
 * every ancestor (`baseReading`), and the umbrella gained about 1300 of them in the 6 days to
 * 2026-12-12. A walk of 5000 took 0.16 s on the Factory box that day.
 */
export const WALK_LIMIT = 5000;

const short = (commit) => commit.slice(0, 12);

/**
 * The reading in `path`, or null when there is none. A file that is no reading throws. A path this
 * user may not read throws CannotRun: the Factory box's copy is the Factory user's, and another user
 * (the Merge queue's) reads its own store through RATCHET_READINGS_DIR (pacms-workspace#5692).
 */
function readingAt(path) {
  let text;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    if (error.code === "EACCES") throw new CannotRun(`the store holding ${path} cannot be read: ${error.message}`);
    throw error;
  }
  const reading = JSON.parse(text);
  if (!reading || typeof reading.commit !== "string") throw new Error(`${path} is no reading: it names no commit`);
  return reading;
}

/**
 * Each checks run of the Merge queue that `store` holds, `{ at, seconds, checks, suites }`, `at` its
 * start, `checks` and `suites` as stored (check-run.mjs's header), empty for a file of the old form.
 * A store with no gate's times holds none; a file that is no JSON throws CannotRun.
 */
export function gatesIn(store) {
  const folder = join(store, GATES_FOLDER);
  if (!existsSync(folder)) return [];
  return readdirSync(folder)
    .filter((name) => name.endsWith(".json"))
    .map((name) => {
      const path = join(folder, name);
      try {
        const { startedAt, seconds, checks, suites } = JSON.parse(readFileSync(path, "utf8"));
        return { at: startedAt, seconds, checks: checks ?? [], suites: suites ?? [] };
      } catch (error) {
        throw new CannotRun(`${path} is no gate time: ${error.message}`);
      }
    });
}

/**
 * The newest stored reading of `repo` at the first of `commits` that has one: `commits` is the
 * merge-base, then its older ancestors, newest first. `{ reading, commit, line }`, `line`
 * saying which commit's reading it read, or that it read none (`reading` and `commit` null then).
 */
export function storedReading(store, repo, commits) {
  for (const [back, commit] of commits.entries()) {
    const reading = readingAt(readingPath(store, repo, commit));
    if (!reading) continue;
    const where = back === 0 ? "the merge-base" : `${back} commit${back === 1 ? "" : "s"} before the merge-base ${short(commits[0])}`;
    return { reading, commit, line: `read the ${repo} reading of ${short(commit)} (${where}), measured ${reading.measuredAt} by ${reading.source}` };
  }
  const where = commits.length ? `${short(commits[0])} or the ${commits.length - 1} commits before it` : "no merge-base";
  return { reading: null, commit: null, line: `read no ${repo} reading: the store ${store} holds none for ${where}` };
}

/**
 * The stored reading of `repo` for the merge-base `mergeBase` of the git repo at `cwd`. It is the
 * merge-base's own reading, or else the newest reading of its ancestors by commit date, at most
 * WALK_LIMIT commits back. It throws CannotRun when git cannot list the commits.
 *
 * The walk reads every ancestor, not the first-parent line alone. A laptop's "Merge
 * remote-tracking branch 'origin/main'" makes origin's earlier tip a second parent. On 2026-12-12
 * the umbrella's seed reading (0a4e727dd) was on no first-parent line of origin's main. Only the
 * Merge queue writes a reading, of a commit it landed. So each reading found is of an earlier tip.
 */
export function baseReading(repo, mergeBase, { store = READINGS_DIR, limit = WALK_LIMIT, cwd = process.cwd() } = {}) {
  const run = spawnSync("git", ["rev-list", "-n", String(limit), mergeBase], { cwd, encoding: "utf8" });
  if (run.status !== 0) throw new CannotRun(`git rev-list ${mergeBase}: ${run.stderr.trim()}`);
  return storedReading(store, repo, run.stdout.split("\n").filter(Boolean));
}

/**
 * The judgment of the measured `rule` on the run `run` of a change, against `stored`
 * (storedReading's): `{ pass, lines, refused, admitted }`, as ratchet.mjs `judge` gives it, with the
 * line saying which reading it read first.
 *
 * - `rule`: `{ name, kind: "measured", breaks(run, reading), fix(id, value), onBase(id, reading) }`.
 *   `breaks` gives the Map of the run's new breaks, from id to value: which are new is the rule's
 *   own measure (a test over its budget now and under half of it in the reading). `onBase` gives
 *   what the reading holds at the id, in words.
 * - With no reading, the rule passes and says it read none.
 */
export function judgeReading(rule, { stored, run }) {
  if (rule.kind !== "measured") throw new Error(`${rule.name}: judgeReading judges the measured kind only, not ${rule.kind}`);
  const said = `${rule.name}: ${stored.line}.`;
  if (!stored.reading) return { pass: true, lines: [`${said} It passes.\n`], refused: [], admitted: [] };
  const judged = judge({ ...rule, onBase: (id) => `${rule.onBase(id, stored.reading)} in the reading of ${short(stored.commit)}` }, { bases: [], change: rule.breaks(run, stored.reading) });
  return { ...judged, lines: [`${said}\n`, ...judged.lines] };
}
