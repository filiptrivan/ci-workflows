// Pins the Ratchet module's report (tickets pacms-workspace#4741 and #5680, with check-run.mjs):
// readings of each rule's breaks and the stored checks runs go in. The printed report, its Friction
// patterns and what holds the run up come out.
//
//   node --test ratchet/report.test.mjs

import assert from "node:assert/strict";
import { test } from "node:test";

import { ratchetReport, reportText } from "./report.mjs";

const NOW = "2026-12-12T10:00:00.000Z";
const DAY = 24 * 60 * 60 * 1000;

/** The ISO time `days` days before NOW. */
const ago = (days) => new Date(Date.parse(NOW) - days * DAY).toISOString();

/** A count of `rule` in `repo`, read on the Base branch `days` days before NOW. */
const count = (rule, repo, days, breaks) => ({ rule, repo, at: ago(days), breaks });

/** A gate run that started `days` days before NOW and took `minutes`. */
const gate = (days, minutes) => ({ at: ago(days), seconds: minutes * 60, checks: [], suites: [] });

test("the report prints each rule's breaks now by repo, and its count at the end of each week", () => {
  const counts = [
    count("size cap", "umbrella", 14, 50),
    count("size cap", "umbrella", 7, 45),
    count("size cap", "umbrella", 0, 40),
    count("size cap", "pa-cms", 14, 90),
    count("size cap", "pa-cms", 7, 85),
    count("size cap", "pa-cms", 0, 80),
    count("size cap", "spiderly", 0, 0),
    count("no new plans", "umbrella", 14, 0),
    count("no new plans", "umbrella", 7, 0),
    count("no new plans", "umbrella", 0, 0),
  ];

  const report = ratchetReport({ counts, gates: [], now: NOW, weeks: 3 });
  const text = reportText(report);

  assert.deepEqual(report.rules[1], { rule: "size cap", now: 120, byRepo: { "pa-cms": 80, spiderly: 0, umbrella: 40 }, weeks: [140, 130, 120], stalled: false });
  assert.match(text, /^size cap: 120 breaks now \(pa-cms 80, umbrella 40\)\n {2}each week: 140, 130, 120 \(now\)$/m);
  assert.match(text, /^no new plans: 0 breaks now\n {2}each week: 0, 0, 0 \(now\)$/m);
  assert.doesNotMatch(text, /Friction pattern/);
});

test("a week before a repo's first reading shows as -, and a repo's count is its newest reading at the week's end", () => {
  const counts = [count("size cap", "pa-cms", 9, 30), count("size cap", "pa-cms", 8, 20), count("size cap", "pa-cms", 1, 10)];

  const report = ratchetReport({ counts, gates: [], now: NOW, weeks: 3 });

  assert.deepEqual(report.rules[0].weeks, [null, 20, 10]);
  assert.match(reportText(report), /each week: -, 20, 10 \(now\)/);
});

test("a rule whose breaks did not fall for two weeks is a Friction pattern for the Improvement session", () => {
  const counts = [
    count("size cap", "umbrella", 14, 40),
    count("size cap", "umbrella", 7, 38),
    count("size cap", "umbrella", 0, 41),
    count("no new plans", "umbrella", 14, 5),
    count("no new plans", "umbrella", 0, 4),
  ];

  const report = ratchetReport({ counts, gates: [], now: NOW, weeks: 3 });

  assert.deepEqual(report.frictionPatterns, [
    {
      pattern: "stalled rule",
      subject: "size cap",
      line: "size cap: its breaks did not fall for two weeks: 40 then, 41 now (umbrella 41).",
    },
  ]);
  assert.match(reportText(report), /^Friction patterns for the Improvement session:\n- size cap: its breaks did not fall for two weeks: 40 then, 41 now \(umbrella 41\)\./m);
});

test("a rule at 0 breaks, or with no reading two weeks back, is no Friction pattern", () => {
  const counts = [count("no new plans", "umbrella", 14, 0), count("no new plans", "umbrella", 0, 0), count("size cap", "pa-cms", 13, 7), count("size cap", "pa-cms", 0, 7)];

  const report = ratchetReport({ counts, gates: [], now: NOW, weeks: 2 });

  assert.deepEqual(report.frictionPatterns, []);
});

test("stored runs of the old form only: the report prints the gate's median of each week against its 10 minutes, as before", () => {
  const gates = [gate(10, 6), gate(9, 8), gate(8, 30), gate(3, 7), gate(2, 9), gate(1, 8), gate(0.5, 9)];

  const report = ratchetReport({ counts: [], gates, now: NOW, weeks: 3 });
  const text = reportText(report);

  assert.deepEqual([report.gate.weeks, report.gate.runs, report.gate.checks, report.gate.holdsUp], [[null, 480, 510], [0, 3, 4], [], null]);
  assert.match(text, /^The gate: its median time this week is 8 min 30 s, of 4 runs; its target is 10 min\.\n {2}each week: -, 8 min, 8 min 30 s \(now\)$/m);
  assert.deepEqual(report.frictionPatterns, []);
});

test("the gate is over its target by the median of its last 100 full check runs, and 99 such runs give no judgement", () => {
  /** `count` runs of 12 minutes, one each hour back from NOW. */
  const slow = (count) => Array.from({ length: count }, (_, at) => gate(at / 24, 12));
  const older = Array.from({ length: 150 }, (_, at) => gate(20 + at / 24, 5));

  const hundred = ratchetReport({ counts: [], gates: [...older, ...slow(100)], now: NOW, weeks: 2 });
  const ninetyNine = ratchetReport({ counts: [], gates: slow(99), now: NOW, weeks: 2 });

  assert.deepEqual(hundred.gate.recent, { window: 100, runs: 100, medianSeconds: 720, over: true });
  assert.deepEqual(hundred.frictionPatterns, [
    { pattern: "slow gate", subject: "the gate", line: "the gate: the median of its last 100 full check runs is 12 min, over its target of 10 min." },
  ]);
  assert.match(reportText(hundred), /^The last 100 full check runs: median 12 min, over its target of 10 min\.$/m);
  assert.deepEqual(ninetyNine.gate.recent, { window: 100, runs: 99, medianSeconds: 720, over: null });
  assert.deepEqual(ninetyNine.frictionPatterns, []);
  assert.match(reportText(ninetyNine), /^The last 100 full check runs: only 99 runs stored, median 12 min; no judgement before 100\.$/m);
});

test("one slow week is no slow gate when the last 100 runs are under the target, and a week with no run shows as -", () => {
  const gates = [...Array.from({ length: 98 }, (_, at) => gate(9 + at / 24, 8)), gate(2, 14), gate(1, 15)];

  const report = ratchetReport({ counts: [], gates, now: NOW, weeks: 2 });

  assert.deepEqual(report.gate.recent, { window: 100, runs: 100, medianSeconds: 480, over: false });
  assert.deepEqual(report.frictionPatterns, []);
  assert.match(reportText(report), /each week: 8 min, 14 min 30 s \(now\)\nThe last 100 full check runs: median 8 min, under its target of 10 min\./);
});

test("with no gate run at all, the report says the store holds none", () => {
  assert.match(reportText(ratchetReport({ counts: [], gates: [], now: NOW, weeks: 2 })), /^The gate: no run of the last 2 weeks is stored; its target is 10 min\.$/m);
});

/** A check of `repo` that started `from` seconds after its run's start and took `seconds`, on `track`. */
const check = (repo, name, from, seconds, track = null) => ({ repo, check: name, from, seconds, track });

/** A suite of the check `name` of `repo`: its wall seconds, processor seconds and number of tests. */
const suite = (repo, name, suiteName, seconds, cpuSeconds, tests) => ({ repo, check: name, suite: suiteName, seconds, cpuSeconds, tests });

/** A stored checks run that started `days` days before NOW, with its `checks` and `suites`. */
function run(days, checks, suites = []) {
  const at = ago(days);
  const timed = checks.map(({ from, ...each }) => ({ ...each, startedAt: new Date(Date.parse(at) + from * 1000).toISOString() }));
  return { at, seconds: Math.max(...checks.map(({ from, seconds }) => from + seconds)), checks: timed, suites };
}

test("a suite that doubles behind a slower check shows its rise, and the slower check holds the run up", () => {
  const week = (days, nodeSeconds) =>
    run(days, [check("pa-cms", "API contract", 0, 600), check("umbrella", "node", 0, nodeSeconds)], [suite("umbrella", "node", "node-tests", nodeSeconds, nodeSeconds * 4, 4000)]);
  const gates = [week(9, 100), week(8, 100), week(2, 200), week(1, 200)];

  const report = ratchetReport({ counts: [], gates, now: NOW, weeks: 2 });
  const node = report.gate.checks.find(({ check: name }) => name === "node");

  assert.deepEqual(node.weeks, [100, 200]);
  assert.deepEqual(node.suites[0].weeks, [100, 200]);
  assert.equal(node.suites[0].growth.seconds, 2);
  assert.equal(report.gate.holdsUp.check, "API contract");
  const text = reportText(report);
  assert.match(text, /^umbrella:\n {2}node: 1 min 40 s, 3 min 20 s \(now\)\n {4}suite node-tests: 1 min 40 s, 3 min 20 s \(now\)$/m);
  assert.match(text, /^ {6}since its first week: wall time ×2\.0, tests ×1\.0, processor time per test ×2\.0: costlier tests, a higher time per test$/m);
});

test("a suite with more tests at the same time per test, and one with the same tests at a higher time per test, are told apart", () => {
  const week = (days, grown) =>
    run(
      days,
      [check("pa-storefront", "component", 0, 300), check("spiderly", "dotnet", 0, 300)],
      [suite("pa-storefront", "component", "rs", 100 * grown, 50 * grown, 100 * grown), suite("spiderly", "dotnet", "Spiderly.Tests", 100 * grown, 50 * grown, 100)],
    );

  const report = ratchetReport({ counts: [], gates: [week(9, 1), week(1, 2)], now: NOW, weeks: 2 });
  const [more, costlier] = ["component", "dotnet"].map((name) => report.gate.checks.find(({ check: each }) => each === name).suites[0]);

  assert.deepEqual([more.tests, more.cpuPerTest, more.cause], [[100, 200], [0.5, 0.5], "more tests"]);
  assert.deepEqual([costlier.tests, costlier.cpuPerTest, costlier.cause], [[100, 100], [0.5, 1], "costlier tests"]);
  const text = reportText(report);
  assert.match(text, /suite rs: .*\n {6}processor time per test: 500 ms, 500 ms \(now\)\n {6}tests: 100, 200 \(now\)\n {6}since its first week: .*: more tests, at the same time per test$/m);
  assert.match(text, /suite Spiderly\.Tests: .*\n {6}processor time per test: 500 ms, 1\.0 s \(now\)\n.*\n {6}since its first week: .*: costlier tests, a higher time per test$/m);
});

test("a build that ends last is what holds the run up, and a check with no suite shows its wall time alone", () => {
  const gates = [1, 2, 3].map((days) => run(days, [check("pa-storefront", "installs", 0, 60), check("pa-storefront", "build", 60, 500), check("pa-cms", "size cap", 0, 5)]));
  gates.push(run(4, [check("pa-storefront", "build", 0, 100), check("pa-cms", "size cap", 0, 200)]));

  const report = ratchetReport({ counts: [], gates, now: NOW, weeks: 2 });

  assert.deepEqual(report.gate.holdsUp, {
    repo: "pa-storefront",
    check: "build",
    track: null,
    endsLast: 3,
    runs: 4,
    tiedWith: [],
    medianSeconds: 560,
    longest: { check: "build", medianSeconds: 500 },
    suite: null,
  });
  const text = reportText(report);
  assert.match(text, /^What holds the run up: pa-storefront build ends last in 3 of 4 runs with checks, 9 min 20 s after the run's start \(median\)\.$/m);
  assert.match(text, /^pa-cms:\n {2}size cap: -, 5 s \(now\)$/m);
});

test("a check that ends last on a track names its track's longest check, and that check's longest suite", () => {
  const gates = [1, 2].map((days) =>
    run(
      days,
      [check("pa-cms", "compile", 0, 300, ".NET"), check("pa-cms", "hermetic", 300, 250, ".NET"), check("pa-cms", "integration", 550, 50, ".NET")],
      [suite("pa-cms", "compile", "build", 300, 900, 0), suite("pa-cms", "hermetic", "PACMS.Tests", 250, 1000, 7800)],
    ),
  );

  const report = ratchetReport({ counts: [], gates, now: NOW, weeks: 2 });
  const { holdsUp } = report.gate;

  assert.deepEqual([holdsUp.check, holdsUp.track, holdsUp.longest, holdsUp.suite], ["integration", ".NET", { check: "compile", medianSeconds: 300 }, { suite: "build", medianSeconds: 300 }]);
  assert.match(reportText(report), /Its track \.NET runs its checks one after the other; the longest is compile, 5 min \(median\)\.\n {2}The longest suite of compile is build, 5 min \(median\)\./);
});

test("two checks that end last as often are a tie, and a suite with no stored wall time is never the longest", () => {
  const suites = [suite("umbrella", "node", "node-tests", 200, 800, 4000), suite("umbrella", "node", "unmeasured", null, null, 10)];
  const gates = [run(1, [check("umbrella", "node", 0, 300), check("pa-cms", "bats", 0, 100)], suites), run(2, [check("umbrella", "node", 0, 100), check("pa-cms", "bats", 0, 300)], suites)];

  const report = ratchetReport({ counts: [], gates, now: NOW, weeks: 2 });

  assert.deepEqual([report.gate.holdsUp.check, report.gate.holdsUp.tiedWith, report.gate.holdsUp.suite], ["bats", ["umbrella node"], null]);
  assert.match(reportText(report), /^ {2}It is a tie: umbrella node also ended last as often\.$/m);
  const tied = ratchetReport({ counts: [], gates: gates.slice(0, 1), now: NOW, weeks: 2 });
  assert.deepEqual(tied.gate.holdsUp.suite, { suite: "node-tests", medianSeconds: 200 });
});
