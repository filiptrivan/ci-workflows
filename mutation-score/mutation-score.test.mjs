// Pins the Mutation score rule at its CLI (ticket pacms-workspace#4740): each test builds a real git
// repo and a store of readings in a temp folder, runs the check as the commit-msg hook (`--staged`) and
// the push (`--base <ref>`) run it, and asserts only the exit code and the printed text. The measured
// run's fall, which the nightly ratchet gives, is pinned at `judgeScores`.
//
//   node --test mutation-score/mutation-score.test.mjs

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { FAILING_ITEM_PREFIX } from "../ratchet/cli.mjs";
import { readingPath } from "../ratchet/readings.mjs";
import { isTestPath, judgeScores, ratchetBackOf } from "./mutation-score.mjs";

const CLI = join(dirname(fileURLToPath(import.meta.url)), "mutation-score.mjs");

const git = (dir, ...args) =>
  execFileSync("git", ["-c", "user.name=Check", "-c", "user.email=check@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: dir, encoding: "utf8" }).trim();

/** Writes `files` into `dir` and stages them; a null content deletes its file. */
function stage(dir, files) {
  for (const [path, content] of Object.entries(files)) {
    if (content === null) rmSync(join(dir, path));
    else {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), content);
    }
  }
  git(dir, "add", "-A");
}

const area = (score, killedOnlyScore) => JSON.stringify({ score, killedOnlyScore, files: ["src/stock.mjs"] });

const BEFORE = { "mutation-scores/stock.json": area(60, 55), "src/stock.mjs": "code\n", "src/stock.test.mjs": "a test\n" };

/**
 * A repo whose Base commit holds BEFORE and has a stored reading of stock at 60 % (55 % killed only),
 * as the Merge queue writes it, with `staged` in its index. `{ dir, store, base }`.
 */
function repo(t, staged) {
  const dir = mkdtempSync(join(tmpdir(), "mutation-score-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = join(dir, ".store");
  git(dir, "init", "-q", "-b", "main");
  writeFileSync(join(dir, ".gitignore"), ".store/\n");
  stage(dir, BEFORE);
  git(dir, "commit", "-q", "--no-verify", "-m", "the Base branch");
  const base = git(dir, "rev-parse", "HEAD");
  const path = readingPath(store, "umbrella", base);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify({ repo: "umbrella", commit: base, measuredAt: "2026-12-11T10:00:00Z", source: "the Merge queue", tests: {}, files: {}, lanes: {}, scores: { stock: { score: 60, killedOnlyScore: 55 } } }));
  stage(dir, staged);
  return { dir, store, base };
}

function run({ dir, store }, ...args) {
  const { status, stdout, stderr } = spawnSync("node", [CLI, "--repo", "umbrella", ...args], { cwd: dir, encoding: "utf8", env: { ...process.env, RATCHET_READINGS_DIR: store } });
  return { status, output: stdout + stderr };
}

/** The check as the commit-msg hook runs it on the index, then, once committed with `message`, as the push runs it. */
function bothCalls(at, message) {
  const file = join(at.dir, ".git", "COMMIT_EDITMSG");
  writeFileSync(file, message);
  const staged = run(at, "--staged", "--message-file", file);
  git(at.dir, "commit", "-q", "--no-verify", "-F", file);
  return [staged, run(at, "--base", at.base)];
}

const TRAILED = "test: drop a test that checked nothing\n\nIt asserted on its own fake.\n\nRatchet-back: the test asserted on its own fake\nCo-Authored-By: Someone <x@example.com>\n";

test("a fall with no trailer is refused", (t) => {
  for (const { status, output } of bothCalls(repo(t, { "mutation-scores/stock.json": area(58, 55) }), "chore: a lower score\n")) {
    assert.equal(status, 1, output);
    assert.match(output, /^mutation score: read the umbrella reading of [0-9a-f]{12} \(the merge-base\)/);
    assert.match(output, /mutation score: stock is 58 % \(killed only 55 %\); on the merge-base: 60 % \(killed only 55 %\) in the reading of [0-9a-f]{12}\.\n\nA Mutation score falls only when a test goes or changes on purpose/);
    assert.match(output, /mutation score: 1 fall\n$/);
  }
});

test("a refused fall prints its area's score file as a Failing item, in the form a Merge queue reads", (t) => {
  for (const { output } of bothCalls(repo(t, { "mutation-scores/stock.json": area(58, 55) }), "chore: a lower score\n")) {
    const items = output.split("\n").filter((line) => line.startsWith(FAILING_ITEM_PREFIX));
    assert.deepEqual(items.map((line) => JSON.parse(line.slice(FAILING_ITEM_PREFIX.length))), [{ kind: "file", file: "mutation-scores/stock.json", name: "mutation score", message: "58 % (killed only 55 %)" }]);
  }
});

test("a fall with a Ratchet-back trailer and a diff that deletes a test passes", (t) => {
  for (const { status, output } of bothCalls(repo(t, { "mutation-scores/stock.json": area(52, 50), "src/stock.test.mjs": null }), TRAILED)) {
    assert.equal(status, 0, output);
    assert.match(output, /mutation score: stock is 52 % \(killed only 50 %\); on the merge-base: 60 % \(killed only 55 %\) in the reading of [0-9a-f]{12}\. Admitted: .* has the trailer Ratchet-back: the test asserted on its own fake, and changes or deletes the test src\/stock\.test\.mjs\.\n/);
  }
});

test("a fall with the trailer and no test change is refused, and the refusal says why the trailer does not count", (t) => {
  for (const { status, output } of bothCalls(repo(t, { "mutation-scores/stock.json": area(52, 50), "src/new.test.mjs": "an added test is no change of a test\n" }), TRAILED)) {
    assert.equal(status, 1, output);
    assert.match(output, /The Ratchet-back: trailer of .* does not count: that commit changes or deletes no test\./);
  }
});

test("a deleted area falls to no score", (t) => {
  for (const { status, output } of bothCalls(repo(t, { "mutation-scores/stock.json": null }), "chore: no area\n")) {
    assert.equal(status, 1, output);
    assert.match(output, /stock is no score; on the merge-base: 60 %/);
  }
});

test("a held or raised score passes", (t) => {
  for (const { status, output } of bothCalls(repo(t, { "mutation-scores/stock.json": area(71, 66) }), "test: raise the score\n")) {
    assert.equal(status, 0, output);
    assert.match(output, /mutation score: no score fell against/);
  }
});

test("with no stored reading, the check passes and says so", (t) => {
  const at = repo(t, { "mutation-scores/stock.json": area(10, 5) });
  const { status, output } = run({ ...at, store: join(at.dir, "no-store") }, "--base", at.base);
  assert.equal(status, 0, output);
  assert.match(output, /read no umbrella reading: the store .* holds none for .* It passes\./);
});

test("a trailer admits only the fall of its own commit: a later commit that lowers the score is refused", (t) => {
  const at = repo(t, { "src/stock.test.mjs": null, "mutation-scores/stock.json": area(58, 55) });
  git(at.dir, "commit", "-q", "--no-verify", "-m", TRAILED);
  stage(at.dir, { "mutation-scores/stock.json": area(40, 35) });
  git(at.dir, "commit", "-q", "--no-verify", "-m", "chore: lower it more\n");

  const { status, output } = run(at, "--base", at.base);

  assert.equal(status, 1, output);
  assert.match(output, /stock is 40 % \(killed only 35 %\); on the merge-base: 60 %/);
});

test("a fall with no trailer stays refused when a later commit with the trailer lowers the score more", (t) => {
  const at = repo(t, { "mutation-scores/stock.json": area(58, 55) });
  git(at.dir, "commit", "-q", "--no-verify", "-m", "chore: lower it\n");
  stage(at.dir, { "src/stock.test.mjs": null, "mutation-scores/stock.json": area(40, 35) });
  git(at.dir, "commit", "-q", "--no-verify", "-m", TRAILED);

  assert.equal(run(at, "--base", at.base).status, 1);
});

for (const [rule, now, pass] of [
  ["a hand-written lower killed-only score falls, whatever the score", { score: 61, killedOnlyScore: 54 }, false],
  ["a measured lower score with a higher killed-only score is the box's load", { score: 58, killedOnlyScore: 56, newlySurvived: 0 }, true],
  ["a measured lower score with a newly surviving Mutant falls", { score: 58, killedOnlyScore: 56, newlySurvived: 1 }, false],
  ["a measured lower score with a lower killed-only score falls", { score: 58, killedOnlyScore: 54, newlySurvived: 0 }, false],
  ["a measured run with no Mutant does not fall", { score: null, killedOnlyScore: null, newlySurvived: 0 }, true],
]) {
  test(rule, () => {
    const stored = { reading: { scores: { stock: { score: 60, killedOnlyScore: 55 } } }, commit: "a".repeat(40), line: "read a reading" };
    assert.equal(judgeScores({ stored, scores: { stock: now } }).pass, pass);
  });
}

test("a trailer counts only in the message's last paragraph, with a reason", () => {
  assert.equal(ratchetBackOf("fix: x\n\nratchet-back: the test was wrong\n"), "the test was wrong");
  assert.equal(ratchetBackOf("fix: x\n\nRatchet-back: in the body\n\nCo-Authored-By: a <b@c>\n"), null);
  assert.equal(ratchetBackOf("Ratchet-back: a subject is no trailer\n"), null);
  assert.equal(ratchetBackOf("fix: x\n\nRatchet-back:\n"), null);
});

test("a test file is known by its name or its test project's folder", () => {
  for (const path of ["a/b.test.mjs", "web/x.spec.ts", "scripts/test_y.py", "Backend/PACMS.Tests/Stock/StockTests.cs", "Backend/PACMS.IntegrationTests/Helpers/Db.cs"]) assert.equal(isTestPath(path), true, path);
  for (const path of ["a/b.mjs", "mutation-scores/stock.json", "Backend/PACMS.Business/Stock.cs", "docs/testing.md"]) assert.equal(isTestPath(path), false, path);
});

test("the check refuses wrong options with exit 2", (t) => {
  const at = repo(t, {});
  assert.equal(spawnSync("node", [CLI, "--base", "main"], { cwd: at.dir }).status, 2);
  assert.equal(run(at, "--staged").status, 2);
  assert.equal(run(at, "--base").status, 2);
  assert.equal(run(at, "--bogus").status, 2);
});
