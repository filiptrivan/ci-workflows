// The pointer check's test fixtures: a real git repo written from a map of files, and a run of
// the CLI in it, its report lines without the summary.

import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const CLI = join(dirname(fileURLToPath(import.meta.url)), "pointer-check.mjs");

export function writeTree(dir, files) {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
}

// A real git repo, because "tracked" is what the check resolves against.
export function repo(files, parent = mkdtempSync(join(tmpdir(), "pointer-check-")), name = "repo") {
  const dir = join(parent, name);
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  writeTree(dir, files);
  git(dir, "add", "-A");
  return dir;
}

// A git command in `dir`, its output. A commit's author and committer are the test's, since CI's
// runner names none.
const IDENTITY = { GIT_AUTHOR_NAME: "test", GIT_AUTHOR_EMAIL: "test@example.com", GIT_COMMITTER_NAME: "test", GIT_COMMITTER_EMAIL: "test@example.com" };
export function git(dir, ...args) {
  return execFileSync("git", args, { cwd: dir, encoding: "utf8", env: { ...process.env, ...IDENTITY } }).trim();
}

/** What starts a Failing item's line (pointer-check.mjs). */
export const FAILING_ITEM_PREFIX = "::failing-item::";

export function check(dir, ...args) {
  return checkWithTmp(undefined, dir, ...args);
}

// A run of the CLI whose temporary files go under `tmp`, so a test can see what it leaves.
export function checkWithTmp(tmp, dir, ...args) {
  const env = tmp ? { ...process.env, TMPDIR: tmp } : process.env;
  const run = spawnSync("node", [CLI, ...args], { cwd: dir, encoding: "utf8", env });
  // Each failure's own line; a Failing item's line, for a Merge queue, is set apart as `items`.
  const all = run.stdout.split("\n");
  const lines = all.filter((line) => line.length > 0 && !line.startsWith("pointer-check:") && !line.startsWith(FAILING_ITEM_PREFIX));
  const items = all.filter((line) => line.startsWith(FAILING_ITEM_PREFIX)).map((line) => JSON.parse(line.slice(FAILING_ITEM_PREFIX.length)));
  return { status: run.status, lines, items, stdout: run.stdout, stderr: run.stderr };
}
