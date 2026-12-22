// One run of the check over a checkout. It reads each prose line of each file it selects. It
// resolves each pointer in the line and finds the history notes of a resident file. It returns
// the failures, minus each failure that names a file the repo ignores on purpose.

import { exemptMatcher } from "./exempt.mjs";
import { historyNotes, RESIDENT } from "./history-lint.mjs";
import { pointersIn } from "./pointers.mjs";
import { Repo } from "./repo.mjs";
import { prose } from "./scan.mjs";

// `siblingTrees`, by sibling name, the tree to read each named sibling at, in place of its
// checkout, and `cloneTrees`, by a clone's real path, the tree to read each sibling at whose path
// lands on that clone (sibling-tree.mjs). A tree that cannot be read throws a SiblingTreeError.
export function check(root, { only = [], siblingsBeside, siblingTrees = new Map(), cloneTrees = new Map() } = {}) {
  const repo = new Repo(root, siblingsBeside, { siblingTrees, cloneTrees });
  try {
    repo.readSiblingTrees();
    return checkRepo(repo, only);
  } finally {
    repo.close();
  }
}

function checkRepo(repo, only) {
  const exempt = exemptMatcher(repo.config.exempt);
  const selected = (file) =>
    only.length === 0 || only.some((path) => file === path || file.startsWith(path.endsWith("/") ? path : `${path}/`));
  const failures = [];
  const notesIn = repo.config.historyLint ? historyNotes(repo.config.historyLint.teammates) : undefined;
  let pointerCount = 0;
  let fileCount = 0;
  for (const file of repo.scanned) {
    if (exempt(file) || !selected(file)) continue;
    const lines = prose(repo, file);
    if (lines.length === 0) continue;
    fileCount++;
    if (notesIn && RESIDENT.test(file)) {
      for (const [index, { line, text }] of lines.entries()) {
        for (const note of notesIn(text, nextOf(lines, index))) failures.push({ file, line, ...note });
      }
    }
    for (const { line, pointer, targets } of resolvedPointers(repo, file, lines)) {
      if (targets === undefined) continue;
      pointerCount++;
      if (targets === 1) continue;
      failures.push({
        file,
        line,
        column: pointer.column,
        ignorable: targets === 0 ? pointer.located?.() : undefined,
        reportOnly: pointer.reportOnly,
        message: failureMessage(pointer, targets),
      });
    }
  }
  dropIgnored(failures);
  failures.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : a.line - b.line || a.column - b.column));
  return { failures, pointerCount, fileCount, historyLint: Boolean(repo.config.historyLint) };
}

// The prose line after entry `index` of `lines`, or "" when the next entry is not the next line.
const nextOf = (lines, index) => (lines[index + 1]?.line === lines[index].line + 1 ? lines[index + 1].text : "");

// Each pointer of `lines`, the prose lines of the file `file` of `repo` (scan.mjs `prose` or
// `proseOf`), with what its resolve() gives: `{ line, pointer, targets }`, in line order. `targets`
// is the count of targets, or undefined when the pointer cannot be checked here. Every caller reads
// the pointers of a text through this function, so each applies the same rules.
export function resolvedPointers(repo, file, lines) {
  const resolved = [];
  let previous = "";
  for (const [index, { line, text, kind }] of lines.entries()) {
    for (const pointer of pointersIn(text, { repo, file, kind, previous, next: nextOf(lines, index) })) {
      resolved.push({ line, pointer, targets: pointer.resolve() });
    }
    previous = text;
  }
  return resolved;
}

// The message of a pointer that resolves to `targets`, a count other than 1.
export function failureMessage(pointer, targets) {
  const shown = pointer.heading ? pointer.display : `\`${pointer.display}\``;
  return pointer.refusal ?? `${shown} ${targets === 0 ? "resolves to nothing" : `resolves to ${targets} targets`}`;
}

// A path the repo's ignore rules match names a file that is untracked on purpose (a local secrets
// file, build output), so it is not a pointer that went stale. The rules are tracked, which keeps
// this the same in CI as on a laptop where the file happens to exist. It removes each such failure
// from `failures`. A failure's `ignorable` is what a pointer's `located()` gives: `{ owner, path }`.
// The owner is a Repo, in a checkout or in tree mode.
//
// git refuses a path that runs through a symlink ("beyond a symbolic link", pnpm's node_modules)
// and fails the whole batch with it, so each path is asked about only up to its first symlinked
// directory, that link included: an ignored directory before that point, or the link itself,
// covers everything under it.
export function dropIgnored(failures) {
  const asked = new Map();
  for (const failure of failures) {
    const target = failure.ignorable;
    if (!target?.owner || !target.path || target.path.startsWith("..")) continue;
    if (!asked.has(target.owner)) asked.set(target.owner, new Set());
    for (const candidate of ignoreCandidates(target.owner, target.path)) asked.get(target.owner).add(candidate);
  }
  const ignored = new Map();
  for (const [owner, candidates] of asked) ignored.set(owner, owner.ignored([...candidates]));
  for (let i = failures.length - 1; i >= 0; i--) {
    const target = failures[i].ignorable;
    if (!ignored.has(target?.owner) || !target.path) continue;
    const candidates = ignoreCandidates(target.owner, target.path);
    if (candidates.some((candidate) => ignored.get(target.owner).has(candidate))) failures.splice(i, 1);
  }
}

// The path itself and each directory above it, stopping at the first symlinked directory, which is
// asked about as itself, without the slash git refuses: an Agent box worktree's `node_modules` is a
// symlink to the main checkout's, which the box ignores in `.git/info/exclude` as
// `/Frontend/node_modules`, since the tracked `**/node_modules/` matches only a directory. In a
// checkout, a directory missing from disk ends the list too.
function ignoreCandidates(owner, path) {
  const segments = path.replace(/\/+$/, "").split("/");
  const candidates = [];
  for (let i = 1; i < segments.length; i++) {
    const dir = segments.slice(0, i).join("/");
    const symlink = owner.isSymlink(dir);
    if (symlink) return [...candidates, dir];
    if (symlink === undefined) break;
    candidates.push(`${dir}/`);
  }
  candidates.push(path);
  return candidates;
}
