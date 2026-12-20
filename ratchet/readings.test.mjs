// Pins the Ratchet module's read of a stored reading and its judgment of a measured rule
// (ticket pacms-workspace#4733): a store and a git history go in, and which reading it read, what it
// refuses and what it prints come out.
//
//   node --test ratchet/readings.test.mjs

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { baseReading, judgeReading, readingPath, storedReading } from "./readings.mjs";
import { CannotRun } from "./trees.mjs";

const scratch = (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ratchet-readings-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

const store = (dir, repo, commit, reading) => {
  const path = readingPath(dir, repo, commit);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify({ repo, commit, measuredAt: "2026-12-11T10:00:00Z", source: "the Merge queue", tests: {}, files: {}, lanes: {}, scores: {}, ...reading }));
};

/** A test's budget rule: a test over 5 s now that was under half of it in the reading. */
const budget = {
  name: "Test budget",
  kind: "measured",
  breaks: (run, reading) => new Map(Object.entries(run).filter(([id, seconds]) => seconds > 5 && (reading.tests[id] ?? 0) < 2.5).map(([id, seconds]) => [id, `${seconds} s`])),
  onBase: (id, reading) => `${reading.tests[id] ?? "no"} s`,
  fix: (id) => `Make ${id} fast.`,
};

test("with no reading, a measured rule passes and prints that it read none", (t) => {
  const stored = storedReading(scratch(t), "pa-cms", ["a".repeat(40), "b".repeat(40)]);

  const judged = judgeReading(budget, { stored, run: { slow: 9 } });

  assert.equal(stored.reading, null);
  assert.equal(judged.pass, true);
  assert.match(judged.lines[0], /^Test budget: read no pa-cms reading: the store .* holds none for a{12} or the 1 commits before it\. It passes\.\n$/);
});

test("the module reads the newest stored reading of the merge-base's commit, or the nearest older one, and says which commit it read", (t) => {
  const dir = scratch(t);
  const [mergeBase, parent, older] = ["c".repeat(40), "d".repeat(40), "e".repeat(40)];
  store(dir, "umbrella", older, { tests: { a: 1 } });
  store(dir, "umbrella", parent, { tests: { a: 2 } });
  store(dir, "umbrella", parent, { tests: { a: 3 }, measuredAt: "2026-12-11T11:00:00Z" });

  const nearest = storedReading(dir, "umbrella", [mergeBase, parent, older]);
  store(dir, "umbrella", mergeBase, { tests: { a: 4 } });
  const own = storedReading(dir, "umbrella", [mergeBase, parent, older]);

  assert.equal(nearest.commit, parent);
  assert.equal(nearest.reading.tests.a, 3);
  assert.equal(nearest.line, `read the umbrella reading of ${"d".repeat(12)} (1 commit before the merge-base ${"c".repeat(12)}), measured 2026-12-11T11:00:00Z by the Merge queue`);
  assert.equal(own.commit, mergeBase);
  assert.match(own.line, /\(the merge-base\)/);
});

test("baseReading reads the newest reading among all the merge-base's ancestors, so a Base tip that a later merge made a second parent is still read", (t) => {
  // The shape of history that baseReading's comment names.
  const dir = scratch(t);
  const repo = join(dir, "repo");
  let second = 0;
  const run = (...args) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
      cwd: repo,
      encoding: "utf8",
      env: { ...process.env, GIT_COMMITTER_DATE: `2026-12-11T10:00:${String(second++).padStart(2, "0")}Z` },
    }).trim();
  mkdirSync(repo);
  run("init", "-q", "-b", "main");
  run("commit", "-q", "--allow-empty", "-m", "first");
  const first = run("rev-parse", "HEAD");
  run("checkout", "-q", "-b", "origin-tip");
  run("commit", "-q", "--allow-empty", "-m", "origin's tip");
  const originTip = run("rev-parse", "HEAD");
  run("checkout", "-q", "main");
  run("commit", "-q", "--allow-empty", "-m", "a laptop's own commit");
  run("merge", "-q", "--no-ff", "-m", "Merge remote-tracking branch 'origin/main'", "origin-tip");
  const merge = run("rev-parse", "HEAD");
  const readings = join(dir, "store");
  store(readings, "spiderly", first, { tests: { a: 1 } });
  store(readings, "spiderly", originTip, { tests: { a: 2 } });

  assert.equal(baseReading("spiderly", merge, { store: readings, cwd: repo }).commit, originTip);
});

test("a measured rule refuses only the run's new breaks, and each line names the reading's value and commit", (t) => {
  const dir = scratch(t);
  store(dir, "umbrella", "f".repeat(40), { tests: { "a.test.mjs > slow": 4, "a.test.mjs > fast": 0.1 } });
  const stored = storedReading(dir, "umbrella", ["f".repeat(40)]);

  const judged = judgeReading(budget, { stored, run: { "a.test.mjs > slow": 6, "a.test.mjs > fast": 7 } });

  assert.equal(judged.pass, false);
  assert.deepEqual(judged.refused.map(({ id }) => id), ["a.test.mjs > fast"]);
  assert.match(judged.lines[0], /^Test budget: read the umbrella reading of f{12} \(the merge-base\)/);
  assert.equal(judged.lines[1], `Test budget: a.test.mjs > fast is 7 s; on the merge-base: 0.1 s in the reading of ${"f".repeat(12)}.\n\nMake a.test.mjs > fast fast.\n`);
});

// pacms-workspace#5692: a user who may not enter the Factory box's copy (the Merge queue's own) got EACCES, and the push's run stopped.
test("a store this user may not read cannot run, and names the store and why", { skip: process.getuid?.() === 0 && "root reads every folder" }, (t) => {
  const dir = scratch(t);
  store(dir, "umbrella", "f".repeat(40), {});
  chmodSync(dir, 0o000);
  let thrown;
  try {
    storedReading(dir, "umbrella", ["f".repeat(40)]);
  } catch (error) {
    thrown = error;
  } finally {
    chmodSync(dir, 0o700);
  }

  assert.ok(thrown instanceof CannotRun, String(thrown));
  assert.ok(thrown.message.includes(dir) && thrown.message.includes("EACCES"), thrown.message);
});

test("judgeReading judges the measured kind only", () => {
  assert.throws(() => judgeReading({ ...budget, kind: "exact" }, { stored: { reading: null, line: "" }, run: {} }), /judges the measured kind only, not exact/);
});
