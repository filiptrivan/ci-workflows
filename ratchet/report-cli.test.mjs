// Pins the reads of `ratchet report` (ticket pacms-workspace#4741): a git history, a ci-workflows
// folder and a store go in, and each week's count of a rule and each gate run come out.
//
//   node --test ratchet/report-cli.test.mjs

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { gatesIn, GATES_FOLDER } from "./readings.mjs";
import { NEW_PLAN } from "../no-new-plans/no-new-plans.mjs";
import { breaksIn, countsIn, optionsOf, treeRules, umbrellaRepos } from "./report-cli.mjs";
import { CannotRun } from "./trees.mjs";

const scratch = (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ratchet-report-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = Date.parse("2026-12-12T10:00:00Z");

const write = (dir, files) => {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
};

/** A repo at `dir` whose commits add `files` at `days` days before NOW, oldest first. */
function history(dir, commits) {
  const git = (args, env = {}) => execFileSync("git", ["-C", dir, ...args], { env: { ...process.env, ...env }, stdio: "pipe" });
  git(["init", "-q", "-b", "main"]);
  for (const { days, files } of commits) {
    write(dir, files);
    git(["add", "-A"]);
    const date = new Date(NOW - days * DAY_MS).toISOString();
    git(["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", `${days}`], { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date });
  }
}

const CALLS_PLANS = { ".github/workflows/plans.yml": "jobs:\n  no-new-plans:\n    uses: filiptrivan/ci-workflows/.github/workflows/no-new-plans.yml@main\n" };

test("a rule's count is its breaks on the Base branch commit at each time, once a workflow of that commit calls the rule", async (t) => {
  const dir = scratch(t);
  history(dir, [
    { days: 20, files: { "docs/plans/a.md": "a\n" } },
    { days: 10, files: CALLS_PLANS },
    { days: 3, files: { "docs/plans/b.md": "b\n", "docs/plans/c/notes.md": "c\n" } },
  ]);
  const plans = (await treeRules()).filter(({ name }) => name === "no new plans");

  const counts = countsIn("umbrella", dir, plans, [NOW - 21 * DAY_MS, NOW - 14 * DAY_MS, NOW - 7 * DAY_MS, NOW]);

  assert.deepEqual(counts, [
    { rule: "no new plans", repo: "umbrella", at: "2026-12-05T10:00:00.000Z", breaks: 1 },
    { rule: "no new plans", repo: "umbrella", at: "2026-12-12T10:00:00.000Z", breaks: 3 },
  ]);
});

test("--breaks gives each break now with its files and size, and the commits of the last 30 days that touch them", async (t) => {
  const dir = scratch(t);
  history(dir, [
    { days: 40, files: { "docs/plans/a.md": "a\n" } },
    { days: 20, files: CALLS_PLANS },
    { days: 5, files: { "docs/plans/a.md": "a2\n" } },
  ]);
  const rules = (await treeRules()).filter(({ name }) => name === "no new plans");

  const breaks = breaksIn("umbrella", dir, rules, new Date(NOW).toISOString());

  assert.deepEqual(
    breaks.map(({ fix, ...each }) => each),
    [{ rule: "no new plans", repo: "umbrella", id: "docs/plans/a", value: "a plan of 1 file (docs/plans/a.md)", paths: ["docs/plans/a.md"], bytes: 0, commits: 1 }],
  );
  assert.equal(breaks[0].fix, NEW_PLAN);
  assert.deepEqual(breaksIn("umbrella", dir, rules, new Date(NOW - 30 * DAY_MS).toISOString()), [], "a commit whose workflows call no rule has no break of it");
});

test("the rules are each ci-workflows folder whose module gives breaksOn and which has its reusable workflow, and no other module is imported", async (t) => {
  const root = scratch(t);
  write(root, {
    ".github/workflows/counted.yml": "on: workflow_call\n",
    ".github/workflows/no-count.yml": "on: workflow_call\n",
    "counted/counted.mjs": "export const breaksOn = () => 7;\n",
    "no-count/no-count.mjs": "export const other = 1;\nprocess.exitCode = 3;\n",
    "no-workflow/no-workflow.mjs": "export const breaksOn = () => 1;\n",
  });

  const rules = await treeRules(root);

  assert.deepEqual(rules.map(({ name, workflow }) => [name, workflow]), [["counted", ".github/workflows/counted.yml"]]);
  assert.equal(process.exitCode, undefined, "a module that exports no breaksOn is never imported");
  assert.deepEqual((await treeRules()).map(({ name }) => name), ["no new plans", "retired patterns", "size cap"]);
});

test("with no --repo, the report counts the umbrella and each clone in its top folder", (t) => {
  const umbrella = scratch(t);
  for (const dir of [umbrella, join(umbrella, "pa-cms")]) execFileSync("git", ["init", "-q", dir]);
  mkdirSync(join(umbrella, "docs"));

  assert.deepEqual(umbrellaRepos(umbrella), [
    ["umbrella", umbrella],
    ["pa-cms", join(umbrella, "pa-cms")],
  ]);
  assert.deepEqual(optionsOf([], { umbrella }).repos, umbrellaRepos(umbrella));
});

test("the gate's runs are each file of the store's gates folder, its checks and suites too, and a file of the old form gives none", (t) => {
  const store = scratch(t);
  const check = { repo: "umbrella", check: "node", startedAt: "2026-12-11T09:51:00.000Z", seconds: 245, track: "pre-push hook" };
  const suite = { repo: "umbrella", check: "node", suite: "node-tests", seconds: 245, cpuSeconds: 1916, tests: 7811 };
  write(store, {
    [`${GATES_FOLDER}/2026-12-11T09:50:00.000Z.json`]: JSON.stringify({ startedAt: "2026-12-11T09:50:00.000Z", seconds: 540, checks: [check], suites: [suite] }),
    [`${GATES_FOLDER}/2026-12-11T11:00:00.000Z.json`]: JSON.stringify({ startedAt: "2026-12-11T11:00:00.000Z", seconds: 700 }),
  });

  assert.deepEqual(
    gatesIn(store).sort((a, b) => a.seconds - b.seconds),
    [
      { at: "2026-12-11T09:50:00.000Z", seconds: 540, checks: [check], suites: [suite] },
      { at: "2026-12-11T11:00:00.000Z", seconds: 700, checks: [], suites: [] },
    ],
  );
  assert.deepEqual(gatesIn(join(store, "none")), []);
});

for (const [argv, why] of [
  [["--weeks", "1"], /--weeks takes a whole number of 2 or more/],
  [["--repo", "a"], /--repo takes <name>=<path>/],
  [["--now", "soon"], /--now takes an ISO time/],
  [["--store"], /--store needs a value/],
  [["--fast"], /unknown option --fast/],
  [[], /no repo to count/],
]) {
  test(`${argv.join(" ") || "no option"} in a folder that is no clone stops the report with why`, () => {
    assert.throws(() => optionsOf(argv, { umbrella: "/nowhere" }), (error) => error instanceof CannotRun && why.test(error.message));
  });
}

test("--now names the time the report reads at", () => {
  assert.equal(optionsOf(["--repo", "a=.", "--now", "2026-12-12T10:00:00Z"], { umbrella: "/nowhere" }).now, "2026-12-12T10:00:00.000Z");
});
