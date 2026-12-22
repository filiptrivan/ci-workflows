// Pins the ADR numbers check at its CLI, in its two calls: the pre-commit hook's (`--staged`) and
// CI's (no option, HEAD's tree). Each test builds a real git repo in a temp folder and asserts only
// the exit code and the printed text.
//
//   node --test adr-numbers/adr-numbers.test.mjs

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { SHARED_NUMBER } from "./adr-numbers.mjs";

const CLI = join(dirname(fileURLToPath(import.meta.url)), "adr-numbers.mjs");

const git = (dir, ...args) =>
  execFileSync("git", ["-c", "user.name=Check", "-c", "user.email=check@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: dir, encoding: "utf8" }).trim();

/** A real git repo whose index holds `files`, with nothing committed yet. */
function repo(t, files) {
  const dir = mkdtempSync(join(tmpdir(), "adr-numbers-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  git(dir, "init", "-q", "-b", "main");
  for (const [path, content] of Object.entries({ "README.md": "a repo\n", ...files })) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
  git(dir, "add", "-A");
  return dir;
}

function run(dir, ...args) {
  const { status, stdout, stderr } = spawnSync("node", [CLI, ...args], { cwd: dir, encoding: "utf8" });
  return { status, output: stdout + stderr };
}

/** The hook's call on the index of `dir`, then, once it is committed, CI's call on HEAD's tree, each run from its folder `from`. */
function bothCalls(dir, from = ".") {
  const staged = run(join(dir, from), "--staged");
  git(dir, "commit", "-q", "--no-verify", "-m", "a commit");
  return [staged, run(join(dir, from))];
}

test("a tree with two 0007 ADRs fails, naming the number and both paths", (t) => {
  const files = { "docs/adr/0006-one.md": "a\n", "docs/adr/0007-two.md": "b\n", "docs/adr/0007-three.md": "c\n" };
  for (const { status, output } of bothCalls(repo(t, files))) {
    assert.equal(status, 1);
    assert.equal(output, `adr numbers: 0007 is the number of 2 ADRs: docs/adr/0007-three.md, docs/adr/0007-two.md\n\n${SHARED_NUMBER}\n`);
  }
});

test("a call from a subfolder judges the whole repo's docs/adr, as one from its top does", (t) => {
  const files = { "docs/adr/0007-two.md": "b\n", "docs/adr/0007-three.md": "c\n", "src/a.mjs": "a\n" };
  for (const { status, output } of bothCalls(repo(t, files), "src")) {
    assert.equal(status, 1);
    assert.match(output, /^adr numbers: 0007 is the number of 2 ADRs: docs\/adr\/0007-three\.md, docs\/adr\/0007-two\.md$/m);
  }
});

test("a tree whose ADRs each have their own number passes, and so does a tree with no docs/adr", (t) => {
  for (const files of [{ "docs/adr/0001-one.md": "a\n", "docs/adr/0002-two.md": "b\n" }, {}]) {
    for (const { status, output } of bothCalls(repo(t, files))) {
      assert.equal(status, 0, output);
      assert.match(output, /^adr numbers: each ADR has its own number$/m);
    }
  }
});

test("only a numbered Markdown file right in docs/adr is an ADR: a template, a subfolder's file and another folder's are none", (t) => {
  const files = {
    "docs/adr/0007-one.md": "a\n",
    "docs/adr/0007-notes.txt": "b\n",
    "docs/adr/old/0007-two.md": "c\n",
    "pkg/docs/adr/0007-three.md": "d\n",
    "docs/adr/template.md": "e\n",
  };
  for (const { status, output } of bothCalls(repo(t, files))) assert.equal(status, 0, output);
});

test("an unknown argument exits 2", (t) => {
  assert.equal(run(repo(t, {}), "--base").status, 2);
});
