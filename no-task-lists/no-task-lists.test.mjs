// Pins the No task lists check at its CLI, run as a pre-commit hook (`--staged`) and CI (whole-tree
// mode, with or without `--base`) run it: each test builds a real git repo in a temp folder and
// asserts only the exit code and the printed text.
//
//   node --test no-task-lists/no-task-lists.test.mjs

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const CLI = join(dirname(fileURLToPath(import.meta.url)), "no-task-lists.mjs");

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

/** A real git repo whose HEAD holds `head` and whose index holds `staged` on top of it. */
function repo(t, head, staged = {}) {
  const dir = mkdtempSync(join(tmpdir(), "no-task-lists-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  git(dir, "init", "-q", "-b", "main");
  stage(dir, { "README.md": "a repo\n", ...head });
  git(dir, "commit", "-q", "--no-verify", "-m", "the tree before this commit");
  stage(dir, staged);
  return dir;
}

/** The same repo with `files` committed, as a commit made with --no-verify leaves it for CI. */
function committed(t, files) {
  const dir = repo(t, {}, files);
  git(dir, "commit", "-q", "--no-verify", "-m", "a commit past the hook");
  return dir;
}

function run(dir, ...args) {
  const { status, stdout, stderr } = spawnSync(process.execPath, [CLI, ...args], { cwd: dir, encoding: "utf8" });
  return { status, output: stdout + stderr };
}

/** Each call CI makes: whole-tree, and whole-tree with a base. */
const ciCalls = (dir) => [run(dir), run(dir, "--base", git(dir, "rev-parse", "HEAD~1"))];

const LISTS = { "TODO.md": "- [ ] a task\n", "docs/todo-list.md": "- [ ] a task\n" };

const COMMENTS = {
  "src/Order.cs": "class Order\n{\n    // TODO: round the price\n}\n",
  "scripts/run.sh": "#!/bin/sh\n# FIXME quote the path\necho run\n",
  "docs/guide.md": "# Guide\n\n<!-- XXX the second half -->\n",
};

const PROSE = {
  "docs/rules.md": "# TODO list\n\nA TODO comment is banned.\n\n* TODO items go on the board.\n\n`// TODO` is the form it refuses.\n",
  "src/a.ts": 'const label = "// TODO";\nconst word = \'TODO\';\nconst sum = a * b; // the sum, not a TODO\n',
  "src/TodoList.cs": "class TodoList {}\n",
};

test("--staged refuses TODO.md at the root and docs/todo-list.md, naming each path", (t) => {
  const { status, output } = run(repo(t, {}, LISTS), "--staged");
  assert.equal(status, 1);
  assert.match(output, /^TODO\.md: a task list file/m);
  assert.match(output, /^docs\/todo-list\.md: a task list file/m);
});

test("CI's calls refuse TODO.md at the root and docs/todo-list.md", (t) => {
  for (const { status, output } of ciCalls(committed(t, LISTS))) {
    assert.equal(status, 1);
    assert.match(output, /^TODO\.md: /m);
    assert.match(output, /^docs\/todo-list\.md: /m);
  }
});

test("--staged refuses a comment in C#, a shell script and Markdown, each with its path and line", (t) => {
  const { status, output } = run(repo(t, {}, COMMENTS), "--staged");
  assert.equal(status, 1);
  assert.match(output, /^src\/Order\.cs:3: a task comment/m);
  assert.match(output, /^scripts\/run\.sh:2: a task comment/m);
  assert.match(output, /^docs\/guide\.md:3: a task comment/m);
});

test("CI's calls refuse the same comments, each with its path and line", (t) => {
  for (const { status, output } of ciCalls(committed(t, COMMENTS))) {
    assert.equal(status, 1);
    assert.match(output, /^src\/Order\.cs:3: /m);
    assert.match(output, /^scripts\/run\.sh:2: /m);
    assert.match(output, /^docs\/guide\.md:3: /m);
  }
});

test("each comment form is refused: //, #, /*, *, <!--, -- and '", (t) => {
  // Each form holds W for the word, so this file holds none of the forms itself.
  const words = ["TODO", "FIXME", "XXX"];
  const forms = ["// W", "//W: x", "/// W", "# W", "/* W */", " * W", "/** W", "<!-- W", "-- W", "' W", "x = 1;  // @W"].map((form, at) =>
    form.replace("W", words[at % words.length]),
  );
  const files = Object.fromEntries(forms.map((form, at) => [`src/f${at}.txt`, `${form}\n`]));
  const { status, output } = run(repo(t, {}, files), "--staged");
  assert.equal(status, 1);
  for (const at of forms.keys()) assert.match(output, new RegExp(`^src/f${at}\\.txt:1: `, "m"), forms[at]);
});

test("the word in a sentence, a string, a heading, a Markdown list item and a name passes", (t) => {
  assert.equal(run(repo(t, {}, PROSE), "--staged").status, 0);
  for (const { status, output } of ciCalls(committed(t, PROSE))) assert.equal(status, 0, output);
});

test("the word only whole and in capitals is refused", (t) => {
  const { status } = run(repo(t, {}, { "src/a.js": "// TODOS\n// todo: lower case\n// XXXL size\n" }), "--staged");
  assert.equal(status, 0);
});

test("--staged judges only the lines a commit adds, not those HEAD holds", (t) => {
  const dir = repo(t, { "src/old.js": "// TODO: old\n" }, { "src/old.js": "// TODO: old\nconst a = 1;\n" });
  assert.equal(run(dir, "--staged").status, 0);
});

test("--staged passes a commit that deletes todo.md", (t) => {
  const dir = repo(t, { "todo.md": "- [ ] a task\n" }, { "todo.md": null });
  const { status, output } = run(dir, "--staged");
  assert.equal(status, 0, output);
});

test("--staged refuses a file renamed to todo.md", (t) => {
  const dir = repo(t, { "notes.md": "notes\n" });
  renameSync(join(dir, "notes.md"), join(dir, "todo.md"));
  git(dir, "add", "-A");
  const { status, output } = run(dir, "--staged");
  assert.equal(status, 1);
  assert.match(output, /^todo\.md: a task list file/m);
});

test("--staged passes a commit that touches no task list", (t) => {
  assert.equal(run(repo(t, {}, { "src/a.mjs": "export const a = 1;\n" }), "--staged").status, 0);
});

test("--staged works on a repo's first commit", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "no-task-lists-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  git(dir, "init", "-q", "-b", "main");
  stage(dir, { "todo.md": "- [ ] a task\n" });
  assert.equal(run(dir, "--staged").status, 1);
});

test("the whole-tree mode skips a binary file", (t) => {
  const dir = committed(t, { "img.bin": Buffer.from("\0\0// TODO\0") });
  assert.equal(run(dir).status, 0);
});

test("--base exits 2 when it names no commit, and an unknown argument exits 2", (t) => {
  const dir = repo(t, {});
  assert.equal(run(dir, "--base", "no-such-ref").status, 2);
  assert.equal(run(dir, "--everything").status, 2);
});
