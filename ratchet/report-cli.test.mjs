// Pins the reads of `ratchet report` (ticket pacms-workspace#4741): a git history and a store of
// readings go in, and each week's count of a rule and each gate run come out.
//
//   node --test ratchet/report-cli.test.mjs

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { countsIn, gatesIn, optionsOf, TREE_RULES } from "./report-cli.mjs";
import { CannotRun } from "./trees.mjs";

const scratch = (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ratchet-report-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = Date.parse("2026-12-12T10:00:00Z");

/** A repo at `dir` whose commits add `files` at `days` days before NOW, oldest first. */
function history(dir, commits) {
  const git = (args, env = {}) => execFileSync("git", ["-C", dir, ...args], { env: { ...process.env, ...env }, stdio: "pipe" });
  git(["init", "-q", "-b", "main"]);
  for (const { days, files } of commits) {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(join(dir, path, ".."), { recursive: true });
      writeFileSync(join(dir, path), text);
    }
    git(["add", "-A"]);
    const date = new Date(NOW - days * DAY_MS).toISOString();
    git(["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", `${days}`], { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date });
  }
}

test("a rule's count is its breaks on the Base branch commit at the end of each week, and a week before the first commit has none", (t) => {
  const dir = scratch(t);
  history(dir, [
    { days: 10, files: { "docs/plans/a.md": "a\n" } },
    { days: 3, files: { "docs/plans/b.md": "b\n", "docs/plans/c/notes.md": "c\n" } },
  ]);
  const plans = TREE_RULES.filter(({ name }) => name === "no new plans");

  const counts = countsIn("umbrella", dir, plans, [NOW, NOW - 7 * DAY_MS, NOW - 14 * DAY_MS]);

  assert.deepEqual(counts, [
    { rule: "no new plans", repo: "umbrella", at: "2026-12-12T10:00:00.000Z", breaks: 3 },
    { rule: "no new plans", repo: "umbrella", at: "2026-12-05T10:00:00.000Z", breaks: 1 },
  ]);
});

test("the gate's runs are read once for each Merge group, though each repo it landed holds a copy", (t) => {
  const store = scratch(t);
  const reading = (repo, commit, gate) => {
    mkdirSync(join(store, repo), { recursive: true });
    writeFileSync(join(store, repo, `${commit}.json`), JSON.stringify({ repo, commit, measuredAt: "2026-12-11T10:00:00Z", source: "the Merge queue", tests: {}, files: {}, lanes: {}, scores: {}, ...(gate && { gate }) }));
  };
  reading("umbrella", "a".repeat(40), { startedAt: "2026-12-11T09:50:00.000Z", seconds: 540 });
  reading("pa-cms", "b".repeat(40), { startedAt: "2026-12-11T09:50:00.000Z", seconds: 540 });
  reading("pa-cms", "c".repeat(40), { startedAt: "2026-12-11T11:00:00.000Z", seconds: 700 });
  reading("spiderly", "d".repeat(40), null);

  const gates = gatesIn(store).sort((a, b) => a.seconds - b.seconds);

  assert.deepEqual(gates, [
    { at: "2026-12-11T09:50:00.000Z", seconds: 540 },
    { at: "2026-12-11T11:00:00.000Z", seconds: 700 },
  ]);
  assert.deepEqual(gatesIn(join(store, "none")), []);
});

test("a wrong option stops the report with why", () => {
  const umbrella = "/nowhere";
  assert.throws(() => optionsOf(["--weeks", "1", "--repo", "a=."], { umbrella }), CannotRun);
  assert.throws(() => optionsOf(["--repo", "a"], { umbrella }), /--repo takes <name>=<path>/);
  assert.throws(() => optionsOf([], { umbrella }), /no repo to count/);
  assert.equal(optionsOf(["--repo", "a=.", "--now", "2026-12-12T10:00:00Z", "--json"], { umbrella }).now, "2026-12-12T10:00:00.000Z");
});
