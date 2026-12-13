// The Ratchet module's report (spec pacms-workspace#4728, ticket pacms-workspace#4741; umbrella ADR
// 0317 decisions 9 and 10): each rule's breaks now, by repo, and its count at the end of each week;
// and the gate's median time of each week against its 10 minutes. Its readers are Filip, the
// Improvement session (its Friction patterns) and the Ratchet ticket job.
//
// This file only judges and prints. The reads of each repo's Base branch and of the Merge queue's
// store are report-cli.mjs's. A week ends at `now`'s time of day, so the week "now" is the 7 days before
// `now`, and the report's two-week judgments and its weekly lines agree.
//
// Two Friction patterns, which the Improvement session reads as measured, with no episodes to group:
//   - a stalled rule: its breaks now are more than 0, and no fewer than 14 days before;
//   - a slow gate: its median time is over its target in each of the last two weeks.
// No check fails a run on the gate's time: it is a target here, never a limit.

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

const byName = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** The median of `values`, or null for none. */
function median(values) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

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
 * - `gates`: each `{ at, seconds }`, one Merge group's checks run that started at `at`.
 *
 * It gives `{ now, weeks, rules, gate, frictionPatterns }`:
 * - `rules`: by name, each `{ rule, now, byRepo, weeks, stalled }`, `weeks` the total at the end of
 *   each week, the oldest first and now last, null for a week before the rule's first reading.
 * - `gate`: `{ targetSeconds, weeks, runs, slow }`, each week's median seconds (null with no run) and
 *   its number of runs, the oldest first.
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

  const ofWeek = weekEnds.map((time) => gates.filter(({ at }) => Date.parse(at) > time - WEEK_MS && Date.parse(at) <= time).map(({ seconds }) => seconds));
  const medians = ofWeek.map(median);
  const [before, last] = medians.slice(-2);
  const slow = weeks >= 2 && before !== null && last !== null && before > targetSeconds && last > targetSeconds;
  if (slow) {
    frictionPatterns.push({
      pattern: "slow gate",
      subject: "the gate",
      line: `the gate: its median time was over ${duration(targetSeconds)} for two weeks: ${duration(before)} the week before, ${duration(last)} this week.`,
    });
  }

  return { now, weeks, rules, gate: { targetSeconds, weeks: medians, runs: ofWeek.map((each) => each.length), slow }, frictionPatterns };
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

/** A week's line: each value in words, "-" for none, the last one marked "(now)". */
const weekLine = (values, say) => `  each week: ${values.map((value) => (value === null ? "-" : say(value))).join(", ")} (now)`;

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
  if (frictionPatterns.length > 0) lines.push("", "Friction patterns for the Improvement session:", ...frictionPatterns.map(({ line }) => `- ${line}`));
  return `${lines.join("\n")}\n`;
}
