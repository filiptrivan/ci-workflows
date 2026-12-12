#!/usr/bin/env node
// The Time cap, a measured rule of the Ratchet module (spec pacms-workspace#4728, ticket
// pacms-workspace#4738; umbrella ADR 0317 decision 5). It is the one Time cap of every repo: the
// umbrella's lanes (scripts/ci/run.mjs) and every other repo's Pre-push checks in the Merge queue
// (scripts/deploy-watch/pre-push-checks.mjs) call it after a green lane, as a check of its own name
// (`checkName`), so the Load record keeps its red apart from the lane's tests.
//
// A tool sets each lane's cap: about twice the median of the lane's green wall times in the stored
// reading of the merge-base (ratchet/readings.mjs, its `laneRuns`), in either direction. A lane
// keeps today's cap (TODAY_CAPS) until the reading holds MIN_RUNS green runs. No person raises a cap.
// The cap stops a hung run and judges no single test: the test budget judges a test.
//
//   node time-cap/time-cap.mjs --repo <repo> --lane <lane> --seconds <n> [--git <dir>] [--commit <ref>]
//
// It reads the reading of `--commit` (HEAD by default) in the git repo at `--git` (the cwd by
// default), or the nearest older one. Exits 1 when the lane ran over its cap, 0 when it did not or
// has no cap yet, 2 when it cannot run.

import { pathToFileURL } from "node:url";

import { judge } from "../ratchet/ratchet.mjs";
import { baseReading, READINGS_DIR } from "../ratchet/readings.mjs";
import { CannotRun } from "../ratchet/trees.mjs";

/** How many green runs of a lane a reading needs before a tool sets its cap. */
export const MIN_RUNS = 10;

/** A cap is this many times the median of the lane's green runs. */
export const MEDIAN_TIMES = 2;

/**
 * Each lane's cap, in seconds, until its reading holds MIN_RUNS green runs: the cap the lane had where
 * it runs now, the Factory box. A lane with none keeps only its runner's stop (the Merge queue's
 * CHECK_MINUTES, scripts/deploy-watch/pre-push-check-runner.mjs).
 * - umbrella node: 1540 s, the cap its CI run had. Its box runs took 342 to 376 s (2026-11-14).
 * - pa-cms's lanes had caps in CI only (680 s hermetic, 100 s Integration, 420 s API contract), on
 *   GitHub's runners. A box lane's time holds its wait for Core slots (the hermetic lane waited 9 min
 *   and ran 16.5 min on 2026-12-07, pacms-workspace#4088), so those caps would fail a green box run.
 */
export const TODAY_CAPS = Object.freeze({ umbrella: Object.freeze({ node: 1540 }) });

/** The Time cap's check name for `lane`, as the Load record and a lane's line name it. */
export const checkName = (lane) => `time cap of ${lane}`;

/** The median of `values`, a list of numbers that is not empty. */
export function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

/**
 * The cap of `lane` of `repo` from `reading` (or null): `{ seconds, why }`, `seconds` null when the
 * lane has no cap yet. With MIN_RUNS or more green runs in `reading.laneRuns[lane]`, about
 * MEDIAN_TIMES their median; else TODAY_CAPS's.
 */
export function capOf(repo, lane, reading) {
  const runs = reading?.laneRuns?.[lane] ?? [];
  if (runs.length >= MIN_RUNS) {
    const middle = median(runs);
    return { seconds: Math.round(MEDIAN_TIMES * middle), why: `${MEDIAN_TIMES} times the median ${Math.round(middle)} s of its ${runs.length} green runs` };
  }
  const kept = TODAY_CAPS[repo]?.[lane] ?? null;
  const fewer = `its reading holds ${runs.length} of the ${MIN_RUNS} green runs a measured cap needs`;
  return kept === null ? { seconds: null, why: `no cap yet: ${fewer}` } : { seconds: kept, why: `today's cap, since ${fewer}` };
}

/**
 * The judgment of a green run of `lane` of `repo` that took `seconds`, against `stored` (readings.mjs
 * `storedReading`'s): ratchet.mjs `judge`'s `{ pass, lines, refused }`, each line opening with the
 * lane's checkName, the first saying which reading it read and the cap. It is not readings.mjs
 * `judgeReading`, whose measured rule passes with no reading (pacms-workspace#4733): a lane keeps
 * today's cap with none. It takes ratchet.mjs `judge`'s line format.
 */
export function judgeTimeCap({ repo, lane, seconds, stored }) {
  const name = checkName(lane);
  const cap = capOf(repo, lane, stored.reading);
  const said = `${name}: ${stored.line}; the cap is ${cap.seconds === null ? "none" : `${cap.seconds} s`}, ${cap.why}.\n`;
  const over = cap.seconds !== null && seconds > cap.seconds;
  const rule = {
    name,
    onBase: () => `a cap of ${cap.seconds} s, ${cap.why}`,
    fix: () =>
      `The ${lane} lane ran past its Time cap, so something in it hangs or waits. Find the wait in its log and remove it. ` +
      `The cap is set from measurement and moves with the lane's median; no hand edit raises it.`,
  };
  const judged = judge(rule, { bases: [], change: over ? new Map([[lane, `${Math.round(seconds)} s`]]) : new Map() });
  return { ...judged, lines: [said, ...judged.lines] };
}

/** The options `argv`: `{ repo, lane, seconds, git, commit }`; it throws CannotRun on a wrong one. */
export function optionsOf(argv) {
  const options = { git: process.cwd(), commit: "HEAD" };
  const names = { "--repo": "repo", "--lane": "lane", "--seconds": "seconds", "--git": "git", "--commit": "commit" };
  for (let at = 0; at < argv.length; at += 2) {
    const name = names[argv[at]];
    if (!name) throw new CannotRun(`unknown option ${argv[at]}`);
    if (at + 1 === argv.length) throw new CannotRun(`${argv[at]} needs a value`);
    options[name] = argv[at + 1];
  }
  for (const needed of ["repo", "lane", "seconds"]) if (options[needed] === undefined) throw new CannotRun(`--${needed} is needed`);
  options.seconds = Number(options.seconds);
  if (!Number.isFinite(options.seconds) || options.seconds < 0) throw new CannotRun(`--seconds needs a number of seconds`);
  return options;
}

/** The run on `argv`: its exit code. */
export function main(argv, { store = READINGS_DIR, write = (text) => process.stdout.write(text), error = (text) => process.stderr.write(text) } = {}) {
  try {
    const { repo, lane, seconds, git, commit } = optionsOf(argv);
    const judged = judgeTimeCap({ repo, lane, seconds, stored: baseReading(repo, commit, { store, cwd: git }) });
    write(judged.lines.join(""));
    return judged.pass ? 0 : 1;
  } catch (thrown) {
    if (!(thrown instanceof CannotRun)) throw thrown;
    error(`time cap: ${thrown.message}\n`);
    return 2;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) process.exitCode = main(process.argv.slice(2));
