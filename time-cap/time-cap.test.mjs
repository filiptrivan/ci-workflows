// Pins the Time cap rule (ticket pacms-workspace#4738): a stored reading of a lane's green runs and a
// run's time go in, and the cap, the verdict and the lines come out.
//
//   node --test time-cap/time-cap.test.mjs

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { readingPath, storedReading } from "../ratchet/readings.mjs";
import { capOf, checkName, judgeTimeCap, main, MIN_RUNS } from "./time-cap.mjs";

const scratch = (t) => {
  const dir = mkdtempSync(join(tmpdir(), "time-cap-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

const store = (dir, repo, commit, laneRuns) => {
  const path = readingPath(dir, repo, commit);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify({ repo, commit, measuredAt: "2026-12-12T10:00:00Z", source: "the Merge queue", tests: {}, files: {}, lanes: {}, laneRuns, scores: {} }));
};

/** `count` green runs around `middle` seconds, their median `middle`. */
const runsAround = (middle, count = MIN_RUNS) => Array.from({ length: count }, (_, at) => middle + (at - (count - 1) / 2) * 2);

test("a lane whose green runs have a median of 300 s gets a cap of about 600 s, and a later median of 200 s lowers it", () => {
  const before = capOf("pa-cms", "hermetic", { laneRuns: { hermetic: runsAround(300) } });
  const later = capOf("pa-cms", "hermetic", { laneRuns: { hermetic: runsAround(200, 15) } });

  assert.equal(before.seconds, 600);
  assert.match(before.why, /2 times the median 300 s of its 10 green runs/);
  assert.equal(later.seconds, 400);
});

test("a lane keeps today's cap until the reading holds 10 green runs, and a lane with none has no cap yet", () => {
  const today = { umbrella: { node: 1540 } };

  assert.deepEqual(capOf("umbrella", "node", { laneRuns: { node: runsAround(300, 9) } }, { today }), { seconds: 1540, why: "today's cap, since its reading holds 9 of the 10 green runs a measured cap needs" });
  assert.equal(capOf("umbrella", "node", null, { today }).seconds, 1540);
  assert.equal(capOf("pa-cms", "Karma", null, { today }).seconds, null);
});

test("a run over its cap fails with the Time cap's own check name, naming its time, the cap and how the cap was set", () => {
  const stored = { reading: { laneRuns: { node: runsAround(300) } }, commit: "a".repeat(40), line: "read the umbrella reading of aaaaaaaaaaaa (the merge-base)" };

  const over = judgeTimeCap({ repo: "umbrella", lane: "node", seconds: 650, stored });
  const within = judgeTimeCap({ repo: "umbrella", lane: "node", seconds: 590, stored });

  assert.equal(checkName("node"), "time cap of node");
  assert.equal(over.pass, false);
  assert.equal(over.lines[0], "time cap of node: read the umbrella reading of aaaaaaaaaaaa (the merge-base); the cap is 600 s, 2 times the median 300 s of its 10 green runs.\n");
  assert.match(over.lines[1], /^time cap of node: node is 650 s; on the merge-base: a cap of 600 s, 2 times the median 300 s of its 10 green runs\.\n\nThe node lane ran past its Time cap/);
  assert.equal(within.pass, true);
  assert.equal(within.lines.length, 1);
});

test("with no reading and no cap of today, a lane passes and says it has no cap yet", (t) => {
  const judged = judgeTimeCap({ repo: "pa-cms", lane: "Karma", seconds: 99999, stored: storedReading(scratch(t), "pa-cms", ["b".repeat(40)]) });

  assert.equal(judged.pass, true);
  assert.match(judged.lines[0], /^time cap of Karma: read no pa-cms reading: .*; the cap is none, no cap yet: its reading holds 0 of the 10 green runs/);
});

test("the CLI reads the reading of the commit's first-parent line, and exits 1 over the cap, 0 within it, 2 on a wrong option", (t) => {
  const dir = scratch(t);
  const repo = join(dir, "repo");
  mkdirSync(repo);
  const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: repo, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  git("commit", "-q", "--allow-empty", "-m", "landed");
  const landed = git("rev-parse", "HEAD");
  git("commit", "-q", "--allow-empty", "-m", "the change");
  const readings = join(dir, "store");
  store(readings, "pa-storefront", landed, { build: runsAround(100) });
  const out = [];
  const run = (...argv) => main(["--repo", "pa-storefront", "--lane", "build", "--git", repo, ...argv], { store: readings, write: (text) => out.push(text), error: (text) => out.push(text) });

  assert.equal(run("--seconds", "201"), 1);
  assert.match(out.join(""), /time cap of build: read the pa-storefront reading of [0-9a-f]{12} \(1 commit before the merge-base/);
  assert.equal(run("--seconds", "199"), 0);
  assert.equal(run("--seconds", "soon"), 2);
  assert.match(out.at(-1), /^time cap: --seconds needs a number of seconds\n$/);
});
