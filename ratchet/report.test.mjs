// Pins the Ratchet module's report (ticket pacms-workspace#4741): readings of each rule's breaks and
// of the gate's times go in, and the printed report and its Friction patterns come out.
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
const gate = (days, minutes) => ({ at: ago(days), seconds: minutes * 60 });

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

test("the report prints the gate's median time of each week against its 10 minutes", () => {
  const gates = [gate(10, 6), gate(9, 8), gate(8, 30), gate(3, 7), gate(2, 9), gate(1, 8), gate(0.5, 9)];

  const report = ratchetReport({ counts: [], gates, now: NOW, weeks: 3 });
  const text = reportText(report);

  assert.deepEqual(report.gate, { targetSeconds: 600, weeks: [null, 480, 510], runs: [0, 3, 4], slow: false });
  assert.match(text, /^The gate: its median time this week is 8 min 30 s, of 4 runs; its target is 10 min\.\n {2}each week: -, 8 min, 8 min 30 s \(now\)$/m);
  assert.deepEqual(report.frictionPatterns, []);
});

test("a gate whose median is over 10 minutes for two weeks is a Friction pattern", () => {
  const gates = [gate(13, 11), gate(9, 12), gate(6, 14), gate(2, 9), gate(1, 13)];

  const report = ratchetReport({ counts: [], gates, now: NOW, weeks: 2 });

  assert.equal(report.gate.slow, true);
  assert.deepEqual(report.frictionPatterns, [
    {
      pattern: "slow gate",
      subject: "the gate",
      line: "the gate: its median time was over 10 min for two weeks: 11 min 30 s the week before, 13 min this week.",
    },
  ]);
});

test("a gate over 10 minutes in one week only, or with no run in a week, is no Friction pattern", () => {
  const overOnce = ratchetReport({ counts: [], gates: [gate(9, 9), gate(2, 14)], now: NOW, weeks: 2 });
  const noRun = ratchetReport({ counts: [], gates: [gate(2, 14)], now: NOW, weeks: 2 });

  assert.deepEqual(overOnce.frictionPatterns, []);
  assert.deepEqual(noRun.frictionPatterns, []);
  assert.match(reportText(noRun), /each week: -, 14 min \(now\)/);
});

test("with no gate run at all, the report says the store holds none", () => {
  assert.match(reportText(ratchetReport({ counts: [], gates: [], now: NOW, weeks: 2 })), /^The gate: no run of the last 2 weeks is stored; its target is 10 min\.$/m);
});
