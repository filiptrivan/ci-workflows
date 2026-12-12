#!/usr/bin/env node
// No task lists: a task goes on the team's task board or in an issue, never in a file of the repo.
// A task in a file or a comment has no owner and no priority, and no board shows it.
//
//   node no-task-lists.mjs --staged         a pre-commit hook's call: the files the commit adds and
//                                           the lines it adds; in a merge, only its own changes
//                                           (own-changes/own-changes.mjs)
//   node no-task-lists.mjs [--base <ref>]   CI's call: every file HEAD tracks and every line in it.
//                                           The base only has to name a commit: the whole tree is
//                                           judged, so a commit made with --no-verify still fails.
//                                           It is taken so that the check is called as the other
//                                           checks here are, with a pull request's base or a
//                                           push's previous tip
//
// Exits 1 printing every refusal, 0 otherwise, 2 when it cannot run (git fails, --base names no
// commit, or an argument is unknown).
//
// What it refuses:
// - a file whose name matches todo*.md, in any case, in any folder;
// - one of the three words, whole and in capitals, right after a comment opener (`//`, `#`, `/*`,
//   `*`, `<!--`, `--` or `'`), more opener marks (`///`, `/**`, `@`) allowed between. The opener
//   starts its line or follows a space, `{`, `;` or `)`, so a JSX comment is refused too. A `'`
//   opens a comment only before a space. Only `<!--` opens a comment in a Markdown file, where `#`
//   starts a heading and `*` a list item.
// What it passes: the word in a sentence, after a quote that opens a string ("// TODO", 'TODO'),
// and in a heading. So a doc, or this header, may name the rule.
//
// In a merge, a line is the merge's own only when it is added against each parent: a line that
// one side brought belongs to that side, whose own commits were judged.

import { spawnSync } from "node:child_process";

import { ownChanges, stagedParents } from "../own-changes/own-changes.mjs";

const WORDS = "TODO|FIXME|XXX";
const LIST_FILE = /(^|\/)todo[^/]*\.md$/i;
const MARKDOWN = /\.(md|mdx|markdown)$/i;
const COMMENT = new RegExp(`(?:^|[\\s{;)])(?://|#|/\\*|\\*|<!--|--|'(?=\\s))[\\s/*!#@'-]*\\b(?:${WORDS})\\b`);
const MARKDOWN_COMMENT = new RegExp(`(?:^|\\s)<!--[\\s!-]*\\b(?:${WORDS})\\b`);

const TASK_BOARD = "A task goes on the team's task board or in an issue, never in a file of the repo";
const LIST_RULE = `a task list file (todo*.md). ${TASK_BOARD}`;
const COMMENT_RULE = `a task comment (the word TODO, FIXME or XXX after a comment opener). ${TASK_BOARD}`;

function git(...args) {
  const { status, stdout, stderr } = spawnSync("git", ["-c", "core.quotePath=false", "--literal-pathspecs", ...args], {
    encoding: "utf8",
    maxBuffer: 1 << 28,
  });
  return { status, stdout, stderr };
}

function mustGit(args, okStatuses = [0]) {
  const { status, stdout, stderr } = git(...args);
  if (!okStatuses.includes(status)) {
    console.error(`no task lists: git ${args.join(" ")} failed: ${stderr.trim()}`);
    process.exit(2);
  }
  return stdout;
}

const isTaskComment = (path, text) => (MARKDOWN.test(path) ? MARKDOWN_COMMENT : COMMENT).test(text);

const nameRefusals = (paths) => paths.filter((path) => LIST_FILE.test(path)).map((path) => `${path}: ${LIST_RULE}`);

const lineRefusal = (path, line, text) => (isTaskComment(path, text) ? [`${path}:${line}: ${COMMENT_RULE}`] : []);

/** Every added line of `git diff -U0` output, as [path, line number, text]. */
function addedLines(diff) {
  const added = [];
  let path = null;
  let inHeader = false;
  let line = 0;
  for (const row of diff.split("\n")) {
    if (row.startsWith("diff --git ")) [inHeader, path] = [true, null];
    else if (inHeader && row.startsWith("+++ ")) path = row.startsWith("+++ b/") ? row.slice(6) : null;
    else if (row.startsWith("@@")) [inHeader, line] = [false, Number(/\+(\d+)/.exec(row)[1])];
    else if (!inHeader && path && row.startsWith("+")) added.push([path, line++, row.slice(1)]);
  }
  return added;
}

/** The lines the index adds to `paths` against `parent` (null: HEAD, so an unborn HEAD works too). */
function addedAgainst(parent, paths) {
  const diff = mustGit([
    "diff", "--cached", "-U0", "--no-renames", "--no-color", "--no-ext-diff", "--no-textconv",
    "--src-prefix=a/", "--dst-prefix=b/", ...(parent ? [parent] : []), "--", ...paths,
  ]);
  return addedLines(diff);
}

function stagedRefusals() {
  // A deleted file adds nothing. A rename is a delete and an add, so its new name is judged.
  const changed = [...ownChanges(mustGit)].filter(([, letter]) => letter !== "D");
  const refusals = nameRefusals(changed.filter(([, letter]) => letter === "A").map(([path]) => path));
  if (changed.length === 0) return refusals;
  const paths = changed.map(([path]) => path);
  const [, ...merged] = stagedParents(mustGit);
  const addedByEach = merged.map((parent) => new Set(addedAgainst(parent, paths).map(([path, line]) => `${path}:${line}`)));
  for (const [path, line, text] of addedAgainst(null, paths)) {
    if (addedByEach.every((added) => added.has(`${path}:${line}`))) refusals.push(...lineRefusal(path, line, text));
  }
  return refusals;
}

function treeRefusals() {
  const refusals = nameRefusals(mustGit(["ls-files", "-z"]).split("\0").filter(Boolean));
  // git grep exits 1 when it finds nothing, which is a pass.
  const found = mustGit(["grep", "--cached", "-I", "-n", "-z", "-w", "-E", WORDS], [0, 1]);
  for (const row of found.split("\n").filter(Boolean)) {
    const [path, line, text] = row.split("\0");
    refusals.push(...lineRefusal(path, line, text));
  }
  return refusals;
}

function refusalsOf(args) {
  if (args.length === 1 && args[0] === "--staged") return stagedRefusals();
  if (args.length === 2 && args[0] === "--base") {
    mustGit(["rev-parse", "--verify", "--quiet", `${args[1]}^{commit}`]);
    return treeRefusals();
  }
  if (args.length === 0) return treeRefusals();
  console.error(`no task lists: unknown arguments: ${args.join(" ")}; give --staged, --base <ref> or nothing`);
  process.exit(2);
}

const refusals = refusalsOf(process.argv.slice(2));
for (const refusal of refusals) console.log(refusal);
process.exit(refusals.length ? 1 : 0);
