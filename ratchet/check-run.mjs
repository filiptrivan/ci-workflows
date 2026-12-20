// What the Ratchet report reads from the stored checks runs of the Merge queue (umbrella ADR 0386
// decisions 5 and 6; ticket pacms-workspace#5680): whether the gate is over its target, the time of
// each check and suite of each week, and what holds the run up. report.mjs prints it.
//
// A checks run is readings.mjs `gatesIn`'s: `{ at, seconds, checks, suites }`, each check
// `{ repo, check, startedAt, seconds, track }` and each suite `{ repo, check, suite, seconds,
// cpuSeconds, tests }`. A run of the old form holds no check and no suite. It still counts for the
// gate's median, and for nothing else here.
//
// "A full check run" is one stored checks run of a Merge group, from its start to its end, landed
// or refused: the whole wait, not one check's part of it. The store keeps no other kind.

/** How many of the newest checks runs judge the gate (ADR 0386 decision 5). */
export const RECENT_RUNS = 100;

/**
 * The least ratio, first known week to last, at which the report names why a suite grew. It applies
 * to the number of tests and to the processor time per test.
 */
export const CAUSE_RATIO = 1.25;

/** The order of two names. */
export const byName = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** The median of `values`, or null for none. */
export function median(values) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

/** `runs` started at or before `end` (ms), the oldest first. */
const runsTo = (runs, end) => runs.filter(({ at }) => Date.parse(at) <= end).sort((a, b) => Date.parse(a.at) - Date.parse(b.at));

/**
 * The gate's judgement over the newest RECENT_RUNS runs of `runs` started by `end` (ms):
 * `{ window, runs, medianSeconds, over }`. `over` is null with fewer runs than the window: no
 * judgement then.
 */
export function recentGate(runs, end, targetSeconds) {
  const recent = runsTo(runs, end).slice(-RECENT_RUNS);
  const medianSeconds = median(recent.map(({ seconds }) => seconds));
  return { window: RECENT_RUNS, runs: recent.length, medianSeconds, over: recent.length < RECENT_RUNS ? null : medianSeconds > targetSeconds };
}

const checkKey = ({ repo, check }) => `${repo}\0${check}`;
const suiteKey = ({ repo, check, suite }) => `${repo}\0${check}\0${suite}`;

/** The processor time per test of a stored suite, or null when it gives no processor time or no test. */
const cpuPerTest = ({ cpuSeconds, tests }) => (typeof cpuSeconds === "number" && tests > 0 ? cpuSeconds / tests : null);

/** The median of `values` that are numbers: a stored suite may hold null for a time it did not measure. */
const medianOfNumbers = (values) => median(values.filter((value) => typeof value === "number"));

/** The median of each week's values of `field`, from `weeks` (each a list of entries), null for a week with none. */
const weekMedians = (weeks, field) => weeks.map((entries) => medianOfNumbers(entries.map(field)));

/** The ratio of the last known value of `values` to the first, or null with fewer than two known. */
function ratioOf(values) {
  const known = values.filter((value) => value !== null);
  return known.length < 2 || known[0] <= 0 ? null : known.at(-1) / known[0];
}

/**
 * Why a suite grew, from its `growth` ratios. A rise of the time per test wins, since it points at
 * the code or the setup.
 */
function causeOf({ tests, cpuPerTest }) {
  if (cpuPerTest !== null && cpuPerTest >= CAUSE_RATIO) return "costlier tests";
  if (tests !== null && tests >= CAUSE_RATIO) return "more tests";
  return null;
}

/** The value of `key` in `map`, made by `make` and kept when the map has none. */
function entryFor(map, key, make) {
  if (!map.has(key)) map.set(key, make());
  return map.get(key);
}

/**
 * Each check of `weekRuns` (the runs of each week, the oldest first), sorted by repo, then by its
 * newest week's median, the longest first. Each is `{ repo, check, weeks, suites }`, `weeks` its
 * median wall seconds of each week, null for a week that did not run it.
 *
 * Each suite is `{ suite, weeks, cpuPerTest, tests, growth, cause }`. The first three give each
 * week's median wall seconds, processor seconds per test and number of tests. `growth` gives the
 * ratio of each, `{ seconds, tests, cpuPerTest }` (`ratioOf`), and `cause` is causeOf's.
 */
export function checkWeeks(weekRuns) {
  const checks = new Map();
  const suites = new Map();
  const noEntries = () => weekRuns.map(() => []);
  const checkOf = ({ repo, check }) => entryFor(checks, checkKey({ repo, check }), () => ({ repo, check, entries: noEntries() }));
  weekRuns.forEach((runs, week) => {
    for (const run of runs) {
      for (const each of run.checks) checkOf(each).entries[week].push(each);
      for (const each of run.suites) entryFor(suites, suiteKey(each), () => ({ ...each, entries: noEntries() })).entries[week].push(each);
    }
  });
  // A suite whose check the run did not store still shows, under its check's name.
  for (const each of suites.values()) checkOf(each);
  const newest = (weeks) => weeks.findLast((value) => value !== null) ?? -1;
  return [...checks.values()]
    .map(({ repo, check, entries }) => {
      const own = [...suites.values()]
        .filter((each) => each.repo === repo && each.check === check)
        .map(({ suite, entries: suiteEntries }) => {
          const weeks = weekMedians(suiteEntries, ({ seconds }) => seconds);
          const perTest = weekMedians(suiteEntries, cpuPerTest);
          const tests = weekMedians(suiteEntries, ({ tests: count }) => count);
          const growth = { seconds: ratioOf(weeks), tests: ratioOf(tests), cpuPerTest: ratioOf(perTest) };
          return { suite, weeks, cpuPerTest: perTest, tests, growth, cause: causeOf(growth) };
        })
        .sort((a, b) => newest(b.weeks) - newest(a.weeks) || byName(a.suite, b.suite));
      return { repo, check, weeks: weekMedians(entries, ({ seconds }) => seconds), suites: own };
    })
    .sort((a, b) => byName(a.repo, b.repo) || newest(b.weeks) - newest(a.weeks) || byName(a.check, b.check));
}

/** When `check` ended, in ms. */
const endOf = ({ startedAt, seconds }) => Date.parse(startedAt) + seconds * 1000;

/** The key of `pairs` (`[key, value]`) with the largest value, the first by key on a tie, or null. */
const largest = (pairs) => [...pairs].sort(([ka, a], [kb, b]) => b - a || byName(ka, kb))[0]?.[0] ?? null;

/**
 * What holds the run up: the check that most often ends last. It reads the newest RECENT_RUNS runs
 * that hold checks and started by `end` (ms). It gives null when there is no such run, else
 * `{ repo, check, track, endsLast, runs, tiedWith, medianSeconds, longest, suite }`:
 *
 * - `endsLast`: in how many of the `runs` the check ended last. `tiedWith`: each other check, as
 *   "<repo> <check>", that ended last as often.
 * - `medianSeconds`: the median time from the run's start to the check's end, in those runs.
 * - `longest`: the check the report names, `{ check, medianSeconds }`. On a track, it is the
 *   track's longest check by its median time, since a track runs its checks one after the other.
 * - `suite`: the longest suite of `longest`, `{ suite, medianSeconds }`, or null.
 */
export function holdsUp(runs, end) {
  const timed = runsTo(runs, end)
    .filter(({ checks }) => checks.length > 0)
    .slice(-RECENT_RUNS);
  if (timed.length === 0) return null;
  const lasts = new Map();
  for (const run of timed) {
    const last = run.checks.reduce((latest, each) => (endOf(each) > endOf(latest) ? each : latest));
    entryFor(lasts, checkKey(last), () => ({ repo: last.repo, check: last.check, track: last.track ?? null, waits: [] })).waits.push((endOf(last) - Date.parse(run.at)) / 1000);
  }
  const top = lasts.get(largest([...lasts.entries()].map(([key, { waits }]) => [key, waits.length])));
  const tiedWith = [...lasts.values()].filter((each) => each !== top && each.waits.length === top.waits.length).map(({ repo, check }) => `${repo} ${check}`);
  const timesOf = (list, keyOf, keep) => {
    const times = new Map();
    for (const run of timed) for (const each of run[list].filter(keep)) entryFor(times, keyOf(each), () => []).push(each.seconds);
    return [...times.entries()].map(([key, seconds]) => [key, medianOfNumbers(seconds)]).filter(([, seconds]) => seconds !== null);
  };
  const onTrack = timesOf("checks", ({ check }) => check, (each) => each.repo === top.repo && (top.track === null ? each.check === top.check : each.track === top.track));
  const longestCheck = largest(onTrack) ?? top.check;
  const ownSuites = timesOf("suites", ({ suite }) => suite, (each) => each.repo === top.repo && each.check === longestCheck);
  const longestSuite = largest(ownSuites);
  return {
    repo: top.repo,
    check: top.check,
    track: top.track,
    endsLast: top.waits.length,
    runs: timed.length,
    tiedWith,
    medianSeconds: median(top.waits),
    longest: { check: longestCheck, medianSeconds: new Map(onTrack).get(longestCheck) ?? null },
    suite: longestSuite === null ? null : { suite: longestSuite, medianSeconds: new Map(ownSuites).get(longestSuite) },
  };
}
