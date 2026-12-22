// The Ratchet module's report (spec pacms-workspace#4728, ticket pacms-workspace#4741; umbrella ADR
// 0317 decisions 9 and 10): each rule's breaks now, by repo, and its count at the end of each week;
// and the gate's median time of each week against its 10 minutes. Its readers are Filip, the
// Improvement session (its Friction patterns) and the Ratchet ticket job.
//
// It also shows, from the stored checks runs, each suite's wall time and processor time per test of
// each week, and what holds the run up (umbrella ADR 0386 decision 6; ticket pacms-workspace#5680:
// check-run.mjs).
//
// This file only judges and prints. The reads of each repo's Base branch and of the Merge queue's
// store are report-cli.mjs's. A week ends at `now`'s time of day, so the week "now" is the 7 days before
// `now`, and the report's stall judgment and its weekly lines agree.
//
// Two Friction patterns, which the Improvement session reads as measured, with no episodes to group:
//   - a stalled rule: its breaks now are more than 0, and no fewer than 14 days before;
//   - a slow gate: the median of its last 100 full check runs is over its target (umbrella ADR 0386
//     decision 5, which amends ADR 0317 decision 10). With fewer stored runs, the report judges nothing.
// The line of each week's median is a trend to read, and judges nothing.
// No check fails a run on the gate's time: it is a target here, never a limit.

import { byName, checkWeeks, holdsUp, median, recentGate } from "./check-run.mjs";
import { plural } from "./cli.mjs";

/** The gate's target time, in seconds (ADR 0317 decision 10). */
export const GATE_TARGET_SECONDS = 600;

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

/** The end of each of `weeks` weeks before the ISO time `now`, in ms, the oldest first and `now` last. */
const weekEndsOf = (now, weeks) => Array.from({ length: weeks }, (_, back) => Date.parse(now) - (weeks - 1 - back) * WEEK_MS);

/** The two weeks a stalled rule is judged over: its count now against its count this long before. */
const STALL_MS = 2 * WEEK_MS;

/**
 * Each time, in ms, at which `ratchetReport` over `weeks` weeks to `now` reads a rule's count: each
 * week's end, and the time a stalled rule is judged against. A reader that counts a rule at these
 * times gives the report all it reads.
 */
export const countTimes = (now, weeks) => [...new Set([...weekEndsOf(now, weeks), Date.parse(now) - STALL_MS])].sort((a, b) => a - b);


/**
 * A rule's count at `time` (ms): each repo's newest count at or before it, `{ total, byRepo }`, or
 * null when no repo has a count by then.
 */
function countAt(counts, time) {
  const newest = new Map();
  for (const each of counts) {
    const at = Date.parse(each.at);
    if (at > time) continue;
    const kept = newest.get(each.repo);
    if (!kept || Date.parse(kept.at) < at) newest.set(each.repo, each);
  }
  if (newest.size === 0) return null;
  const byRepo = Object.fromEntries([...newest.keys()].sort(byName).map((repo) => [repo, newest.get(repo).breaks]));
  return { total: Object.values(byRepo).reduce((sum, breaks) => sum + breaks, 0), byRepo };
}

/**
 * The report over `counts` and `gates`, read at `now` (an ISO time), over `weeks` weeks:
 *
 * - `counts`: each `{ rule, repo, at, breaks }`, the number of breaks of `rule` in `repo` that a
 *   reading of its Base branch at the ISO time `at` gave.
 * - `gates`: each `{ at, seconds, checks, suites }`, one Merge group's checks run that started at
 *   `at` (readings.mjs `gatesIn`'s; `checks` and `suites` empty for a run of the old form).
 *
 * It gives `{ now, weeks, rules, gate, frictionPatterns }`:
 * - `rules`: by name, each `{ rule, now, byRepo, weeks, stalled }`, `weeks` the total at the end of
 *   each week, the oldest first and now last, null for a week before the rule's first reading.
 * - `gate`: `{ targetSeconds, weeks, runs, recent, checks, holdsUp }`: each week's median seconds
 *   (null with no run) and its number of runs, the oldest first; `recent` the judgement over the last
 *   100 runs (check-run.mjs `recentGate`); `checks` each check's and suite's times of each week
 *   (`checkWeeks`); `holdsUp` the check that most often ends last (`holdsUp`).
 * - `frictionPatterns`: each `{ pattern, subject, line }`, `pattern` "stalled rule" or "slow gate".
 */
export function ratchetReport({ counts, gates, now, weeks = 8, targetSeconds = GATE_TARGET_SECONDS }) {
  const end = Date.parse(now);
  const weekEnds = weekEndsOf(now, weeks);
  const frictionPatterns = [];

  const rules = [...new Set(counts.map(({ rule }) => rule))].sort(byName).map((rule) => {
    const own = counts.filter((each) => each.rule === rule);
    const current = countAt(own, end) ?? { total: 0, byRepo: {} };
    const before = countAt(own, end - STALL_MS);
    const stalled = before !== null && current.total > 0 && current.total >= before.total;
    if (stalled) {
      frictionPatterns.push({
        pattern: "stalled rule",
        subject: rule,
        line: `${rule}: its breaks did not fall for two weeks: ${before.total} then, ${current.total} now (${repoList(current.byRepo)}).`,
      });
    }
    return { rule, now: current.total, byRepo: current.byRepo, weeks: weekEnds.map((time) => countAt(own, time)?.total ?? null), stalled };
  });

  const ofWeek = weekEnds.map((time) => gates.filter(({ at }) => Date.parse(at) > time - WEEK_MS && Date.parse(at) <= time));
  const recent = recentGate(gates, end, targetSeconds);
  if (recent.over) {
    frictionPatterns.push({
      pattern: "slow gate",
      subject: "the gate",
      line: `the gate: the median of its last ${recent.runs} full check runs is ${duration(recent.medianSeconds)}, over its target of ${duration(targetSeconds)}.`,
    });
  }

  const gate = {
    targetSeconds,
    weeks: ofWeek.map((each) => median(each.map(({ seconds }) => seconds))),
    runs: ofWeek.map((each) => each.length),
    recent,
    checks: checkWeeks(ofWeek),
    holdsUp: holdsUp(gates, end),
  };
  return { now, weeks, rules, gate, frictionPatterns };
}

/** `{ repo: breaks }` in words, each repo with a break: "pa-cms 80, umbrella 40". */
const repoList = (byRepo) =>
  Object.entries(byRepo)
    .filter(([, breaks]) => breaks > 0)
    .map(([repo, breaks]) => `${repo} ${breaks}`)
    .join(", ");

/** `seconds` in words, to the whole second: "8 min 30 s", "8 min", "45 s". */
export function duration(seconds) {
  const whole = Math.round(seconds);
  const minutes = Math.floor(whole / 60);
  const rest = whole % 60;
  if (minutes === 0) return `${rest} s`;
  return rest === 0 ? `${minutes} min` : `${minutes} min ${rest} s`;
}

/** A processor time per test in words: "450 ms" under a second, else "1.2 s". */
export const perTest = (seconds) => (seconds < 1 ? `${Math.round(seconds * 1000)} ms` : `${seconds.toFixed(1)} s`);

/** A week's line: each value in words, "-" for none, the last one marked "(now)", after `label`. */
const weekLine = (values, say, label = "each week", indent = "  ") => `${indent}${label}: ${values.map((value) => (value === null ? "-" : say(value))).join(", ")} (now)`;

/** A ratio in words: "×2.0". */
const times = (ratio) => `×${ratio.toFixed(1)}`;

/** The lines of the gate's judgement over its last 100 runs (check-run.mjs `recentGate`'s). */
function recentLine({ window, runs, medianSeconds, over }, targetSeconds) {
  if (runs === 0) return [];
  if (over === null) return [`The last ${window} full check runs: only ${plural(runs, "run")} stored, median ${duration(medianSeconds)}; no judgement before ${window}.`];
  return [`The last ${window} full check runs: median ${duration(medianSeconds)}, ${over ? "over" : "under"} its target of ${duration(targetSeconds)}.`];
}

/** The lines of what holds the run up (check-run.mjs `holdsUp`'s). */
function holdsUpLines(held) {
  if (!held) return [];
  const lines = [
    `What holds the run up: ${held.repo} ${held.check} ends last in ${held.endsLast} of ${plural(held.runs, "run")} with checks, ${duration(held.medianSeconds)} after the run's start (median).`,
  ];
  if (held.tiedWith.length > 0) lines.push(`  It is a tie: ${held.tiedWith.join(", ")} also ended last as often.`);
  if (held.track !== null) {
    lines.push(`  Its track ${held.track} runs its checks one after the other; the longest is ${held.longest.check}, ${duration(held.longest.medianSeconds)} (median).`);
  }
  if (held.suite) lines.push(`  The longest suite of ${held.longest.check} is ${held.suite.suite}, ${duration(held.suite.medianSeconds)} (median).`);
  return lines;
}

/** Each cause of check-run.mjs `causeOf`, as the text says it. */
const CAUSE_WORDS = { "costlier tests": "costlier tests, a higher time per test", "more tests": "more tests, at the same time per test" };

/** What a suite's growth since its first known week says (check-run.mjs `checkWeeks`'s `growth` and `cause`). */
function growthLine({ growth, cause }) {
  const parts = [
    growth.seconds !== null && `wall time ${times(growth.seconds)}`,
    growth.tests !== null && `tests ${times(growth.tests)}`,
    growth.cpuPerTest !== null && `processor time per test ${times(growth.cpuPerTest)}`,
  ].filter(Boolean);
  if (parts.length === 0) return [];
  return [`      since its first week: ${parts.join(", ")}${cause ? `: ${CAUSE_WORDS[cause]}` : ""}`];
}

/** The lines of each check's and suite's time of each week, by repo (check-run.mjs `checkWeeks`'s). */
function checkLines(checks) {
  if (checks.length === 0) return [];
  const lines = ["Each check's median wall time of each week, the longest first; a suite's under its check:"];
  let repo = null;
  for (const check of checks) {
    if (check.repo !== repo) lines.push(`${check.repo}:`);
    repo = check.repo;
    lines.push(weekLine(check.weeks, duration, check.check));
    for (const suite of check.suites) {
      lines.push(
        weekLine(suite.weeks, duration, `suite ${suite.suite}`, "    "),
        weekLine(suite.cpuPerTest, perTest, "processor time per test", "      "),
        weekLine(suite.tests, (count) => String(Math.round(count)), "tests", "      "),
        ...growthLine(suite),
      );
    }
  }
  return lines;
}

/** The report `report` (ratchetReport's) as the text a person reads. */
export function reportText(report) {
  const { rules, gate, frictionPatterns, weeks, now } = report;
  const lines = [`Ratchet report at ${now}, over ${weeks} weeks; each week ends at this time of day.`, ""];
  for (const rule of rules) {
    const repos = rule.now > 0 ? ` (${repoList(rule.byRepo)})` : "";
    lines.push(`${rule.rule}: ${plural(rule.now, "break")} now${repos}`, weekLine(rule.weeks, String));
  }
  if (rules.length > 0) lines.push("");
  const last = gate.weeks.at(-1);
  if (gate.runs.every((runs) => runs === 0)) lines.push(`The gate: no run of the last ${weeks} weeks is stored; its target is ${duration(gate.targetSeconds)}.`);
  else {
    const thisWeek = last === null ? "no run this week" : `its median time this week is ${duration(last)}, of ${plural(gate.runs.at(-1), "run")}`;
    lines.push(`The gate: ${thisWeek}; its target is ${duration(gate.targetSeconds)}.`, weekLine(gate.weeks, duration));
  }
  lines.push(...recentLine(gate.recent, gate.targetSeconds), ...holdsUpLines(gate.holdsUp));
  const checks = checkLines(gate.checks);
  if (checks.length > 0) lines.push("", ...checks);
  if (frictionPatterns.length > 0) lines.push("", "Friction patterns for the Improvement session:", ...frictionPatterns.map(({ line }) => `- ${line}`));
  return `${lines.join("\n")}\n`;
}
