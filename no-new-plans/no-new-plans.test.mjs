// Pins the No new plans check at its CLI, run as a pre-commit hook (`--staged`) and CI (`--base <ref>`,
// or no option) run it: each test builds a real git repo in a temp folder, so the change and its
// merge-base are two real git trees, and asserts only the exit code and the printed text. It is a rule
// of the Ratchet module (ratchet/ratchet.mjs), so the merge-base holds the known plans, and no list does.
//
//   node --test no-new-plans/no-new-plans.test.mjs

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { NEW_PLAN } from "./no-new-plans.mjs";

const CLI = join(dirname(fileURLToPath(import.meta.url)), "no-new-plans.mjs");

const git = (dir, ...args) =>
  execFileSync("git", ["-c", "user.name=Check", "-c", "user.email=check@example.com", "-c", "commit.gpgsign=false", ...args], {
    cwd: dir,
    encoding: "utf8",
  }).trim();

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

const commit = (dir, message = "a commit") => git(dir, "commit", "-q", "--no-verify", "-m", message);

/** A real git repo whose HEAD holds `head` and whose index holds `staged` on top of it. */
function repo(t, head, staged = {}) {
  const dir = mkdtempSync(join(tmpdir(), "no-new-plans-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  git(dir, "init", "-q", "-b", "main");
  stage(dir, { "README.md": "a repo\n", ...head });
  commit(dir, "the tree before this commit");
  stage(dir, staged);
  return dir;
}

function run(dir, ...args) {
  const { status, stdout, stderr } = spawnSync("node", [CLI, ...args], { cwd: dir, encoding: "utf8" });
  return { status, output: stdout + stderr };
}

/** The check's three calls on what `dir` stages: the hook's, then, once committed, CI's two. */
function allCalls(dir) {
  const staged = run(dir, "--staged");
  const base = git(dir, "rev-parse", "HEAD");
  commit(dir);
  return [staged, run(dir, "--base", base), run(dir)];
}

const PLANS = { "docs/plans/old-plan.md": "old\n", "docs/plans/split-plan.md": "index\n" };

test("a change that adds a plan file is refused, naming the plan, its file, its merge-base value and where its content goes", (t) => {
  for (const { status, output } of allCalls(repo(t, PLANS, { "docs/plans/new-plan.md": "new\n" }))) {
    assert.equal(status, 1);
    assert.equal(
      output,
      `no new plans: docs/plans/new-plan is a plan of 1 file (docs/plans/new-plan.md); on the merge-base: no such plan.\n\n${NEW_PLAN}\n\nno new plans: 1 refusal\n`,
    );
  }
});

test("a new plan in a folder of its own is refused, not only a top-level one", (t) => {
  for (const { status, output } of allCalls(repo(t, PLANS, { "docs/plans/new-plan/a.md": "a\n", "docs/plans/new-plan/b.md": "b\n" }))) {
    assert.equal(status, 1);
    assert.match(output, /^no new plans: docs\/plans\/new-plan is a plan of 2 files \(docs\/plans\/new-plan\/a\.md, docs\/plans\/new-plan\/b\.md\);/m);
  }
});

test("a change to a plan file the merge-base has passes, and so does its deletion", (t) => {
  for (const { status, output } of allCalls(repo(t, PLANS, { "docs/plans/old-plan.md": "edited\n", "docs/plans/split-plan.md": null }))) {
    assert.equal(status, 0, output);
    assert.match(output, /^no new plans: no new plan against the merge-base [0-9a-f]{12}$/m);
  }
});

test("a word-for-word split passes: a new file in the folder beside a plan the merge-base has", (t) => {
  for (const { status, output } of allCalls(repo(t, PLANS, { "docs/plans/split-plan/decisions.md": "moved\n" }))) assert.equal(status, 0, output);
});

test("a change that touches no plan passes, and docs/plans counts at the repo's root only", (t) => {
  for (const { status, output } of allCalls(repo(t, PLANS, { "src/a.mjs": "a\n", "tools/docs/plans/x.md": "x\n" }))) assert.equal(status, 0, output);
});

test("a plan deleted and then added back is new, since the merge-base no longer has it", (t) => {
  const dir = repo(t, PLANS, { "docs/plans/old-plan.md": null });
  commit(dir);
  stage(dir, { "docs/plans/old-plan.md": "back\n" });

  for (const { status } of allCalls(dir)) assert.equal(status, 1);
});

test("no list lets a plan in: a .plans-list that names the new plan changes nothing", (t) => {
  for (const { status } of allCalls(repo(t, { ...PLANS, ".plans-list": "old-plan\n" }, { ".plans-list": "old-plan\nnew-plan\n", "docs/plans/new-plan.md": "new\n" }))) {
    assert.equal(status, 1);
  }
});

test("CI's call compares HEAD with its merge-base with --base, so a plan the base branch had before is not the change's", (t) => {
  const dir = repo(t, PLANS);
  const start = git(dir, "rev-parse", "HEAD");
  git(dir, "checkout", "-q", "-b", "work");
  stage(dir, { "src/a.mjs": "a\n" });
  commit(dir);
  git(dir, "checkout", "-q", "main");
  stage(dir, { "docs/plans/main-plan.md": "on main, by an older rule\n" });
  commit(dir);
  git(dir, "checkout", "-q", "work");
  git(dir, "merge", "-q", "--no-edit", "main");

  assert.equal(run(dir, "--base", "main").status, 0);
  assert.equal(run(dir, "--base", start).status, 1, "against the old tip, the merge brings main's plan");
});

test("in a merge, a plan that a parent holds is known, and a plan the resolution adds is refused", (t) => {
  const dir = repo(t, PLANS);
  git(dir, "checkout", "-q", "-b", "other");
  stage(dir, { "docs/plans/other-plan.md": "from the other side\n" });
  commit(dir);
  git(dir, "checkout", "-q", "main");
  stage(dir, { "src/a.mjs": "a\n" });
  commit(dir);
  git(dir, "merge", "-q", "--no-commit", "other");

  assert.equal(run(dir, "--staged").status, 0);
  stage(dir, { "docs/plans/my-plan.md": "added in the merge\n" });
  const refused = run(dir, "--staged");
  assert.equal(refused.status, 1);
  assert.match(refused.output, /^no new plans: docs\/plans\/my-plan is/m);
  assert.doesNotMatch(refused.output, /other-plan/);
});

test("--base exits 2 when it names no commit", (t) => {
  assert.equal(run(repo(t, PLANS), "--base", "no-such-ref").status, 2);
});
