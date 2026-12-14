// The git reads of the Ratchet module (ratchet.mjs): which tree is the change and which are its
// merge-bases, and what a rule reads of a tree (its files, their sizes, their marks, a file's text).
//
// A tree is `{ ref, name, cwd? }`: `ref` a commit, or null for the index, which a pre-commit hook judges.
// `name` says the tree in a line ("HEAD", a short sha, "the index"). `cwd` is the folder of its repo,
// the process's folder when it has none (ratchet report reads several repos in one process).
//
//   --staged          the change is the index; its merge-bases are the commit's parents: HEAD, and in
//                     a merge each commit MERGE_HEAD names (own-changes/own-changes.mjs).
//   --base <ref>      the change is HEAD; its merge-base is `git merge-base HEAD <ref>`, a pull
//                     request's base or a push's previous tip.
//   (neither)         the change is HEAD; its merge-bases are HEAD's parents.

import { spawnSync } from "node:child_process";

import { stagedParents } from "../own-changes/own-changes.mjs";

/** Why a check cannot run, which exits 2. */
export class CannotRun extends Error {}

/**
 * git's stdout for `args`, a Buffer; throws CannotRun when git fails. A mark counts only from the
 * repo's own `.gitattributes`, so a person's global attributes file and the system's are not read; a
 * clone's `.git/info/attributes` still is, since git has no switch for it.
 */
export function git(args, input, cwd) {
  const run = spawnSync("git", ["-c", "core.quotePath=false", "-c", "core.attributesFile=/dev/null", ...args], {
    input,
    cwd,
    maxBuffer: 2 ** 30,
    env: { ...process.env, GIT_ATTR_NOSYSTEM: "1" },
  });
  if (run.status !== 0) throw new CannotRun(`git ${args.join(" ")}: ${(run.stderr ?? "").toString().trim() || run.error?.message}`);
  return run.stdout;
}

const gitText = (args) => git(args).toString("utf8");

const isCommit = (ref) => spawnSync("git", ["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`]).status === 0;

const commitTree = (ref) => {
  const sha = gitText(["rev-parse", "--verify", `${ref}^{commit}`]).trim();
  return { ref: sha, name: sha.slice(0, 12) };
};

const INDEX = { ref: null, name: "the index" };

/**
 * The change a call judges and its merge-bases, as `{ change, bases }`: see the header. A parent that
 * is not born yet (a repo's first commit) is no merge-base, so every break of that commit is new.
 */
export function changeAndBases({ staged = false, base } = {}) {
  if (staged) {
    const parents = stagedParents(gitText).filter(isCommit);
    return { change: INDEX, bases: parents.map(commitTree) };
  }
  if (base !== undefined) {
    if (!isCommit(base)) throw new CannotRun(`--base ${base} names no commit in this repo`);
    const mergeBase = spawnSync("git", ["merge-base", "HEAD", base], { encoding: "utf8" });
    // Two histories with no shared commit have no merge-base, and every break is new.
    return { change: commitTree("HEAD"), bases: mergeBase.status === 0 ? [commitTree(mergeBase.stdout.trim())] : [] };
  }
  const parents = gitText(["rev-list", "--parents", "-n", "1", "HEAD"]).trim().split(" ").slice(1);
  return { change: commitTree("HEAD"), bases: parents.map(commitTree) };
}

const nulSeparated = (buffer) => buffer.toString("utf8").split("\0").filter(Boolean);

// A regular file's mode, 100644 or 100755: never a symlink (120000) or a submodule (160000).
const REGULAR = /^100[0-7]{3}$/;

/**
 * Each regular file of `tree`, as `{ path, sha, bytes }`: `ls-files -s` and `ls-tree -r` both print
 * `<mode> <fields>\t<path>`, the sha the second field of the one and the third of the other, and
 * `ls-files -s` the stage third. In a conflicted merge the index holds stages 1 to 3 too, and a
 * commit takes stage 0 alone.
 */
export function filesOf(tree) {
  const [args, shaAt] = tree.ref === null ? [["ls-files", "-s", "-z"], 1] : [["ls-tree", "-r", "-z", tree.ref], 2];
  const files = nulSeparated(git(args, undefined, tree.cwd)).flatMap((entry) => {
    const tab = entry.indexOf("\t");
    const fields = entry.slice(0, tab).split(" ");
    const committed = tree.ref !== null || fields[2] === "0";
    return REGULAR.test(fields[0]) && committed ? [{ path: entry.slice(tab + 1), sha: fields[shaAt] }] : [];
  });
  if (files.length === 0) return [];
  const sizes = git(["cat-file", "--batch-check=%(objectsize)"], files.map((file) => `${file.sha}\n`).join(""), tree.cwd)
    .toString("utf8")
    .split("\n");
  return files.map((file, at) => ({ ...file, bytes: Number(sizes[at]) }));
}

/**
 * The path of each file of `tree` under `folder`, a path from the repo's root that ends in `/`, read
 * from the root whatever folder the check runs in. A conflicted path of the index is named once.
 * Unlike `filesOf`, it lists only `folder` and reads no blob sizes, so a rule that needs only names
 * pays for no read of the whole tree.
 */
export function pathsUnder(tree, folder) {
  const args = tree.ref === null ? ["ls-files", "-z", "--full-name", "--", `:(top)${folder}`] : ["ls-tree", "-r", "-z", "--full-tree", "--name-only", tree.ref, "--", folder];
  return [...new Set(nulSeparated(git(args, undefined, tree.cwd)))];
}

/**
 * The `attributes` of each of `paths`, read from the `.gitattributes` files of `tree` (a path need
 * not be in it): a Map from each path to `{ <attribute>: <value> }`, a value "set", "unset",
 * "unspecified" or the text after `=`.
 */
export function attributesOf(tree, paths, attributes) {
  const marks = new Map(paths.map((path) => [path, {}]));
  if (paths.length === 0) return marks;
  const source = tree.ref === null ? ["--cached"] : ["--source", tree.ref];
  // `-z` prints `<path>\0<attribute>\0<value>\0` for each, and a value may be empty (`attr=`).
  const fields = git(["check-attr", "-z", "--stdin", ...source, ...attributes], paths.map((path) => `${path}\0`).join(""), tree.cwd)
    .toString("utf8")
    .split("\0");
  for (let at = 0; at + 2 < fields.length; at += 3) marks.get(fields[at])[fields[at + 1]] = fields[at + 2];
  return marks;
}

/** The content of each blob `shas` names in the repo at `cwd`, as Buffers, in order (`cat-file --batch`). */
export function blobsOf(shas, cwd) {
  if (shas.length === 0) return [];
  const out = git(["cat-file", "--batch"], shas.map((sha) => `${sha}\n`).join(""), cwd);
  const blobs = [];
  let offset = 0;
  for (let at = 0; at < shas.length; at++) {
    // `--batch` prints each blob as `<sha> blob <size>\n<content>\n`.
    const end = out.indexOf(0x0a, offset);
    const size = Number(out.subarray(offset, end).toString("utf8").split(" ")[2]);
    blobs.push(out.subarray(end + 1, end + 1 + size));
    offset = end + 1 + size + 1;
  }
  return blobs;
}

/** The text of `path` in `tree`, or null when it holds none. */
export function textAt(tree, path) {
  // `--batch` answers `<spec> missing` for a path the tree lacks.
  const out = git(["cat-file", "--batch"], `${tree.ref ?? ""}:${path}\n`, tree.cwd);
  const header = out.subarray(0, out.indexOf(0x0a)).toString("utf8");
  if (header.endsWith(" missing")) return null;
  return out.subarray(header.length + 1, header.length + 1 + Number(header.split(" ")[2])).toString("utf8");
}

/**
 * Each place a file of `tree` under `pathspec` holds one of `needles` (fixed strings), as `{ path,
 * match }`, in one `git grep`. Where needles overlap, `match` is the longest at its place, so it holds
 * each shorter needle in it. Binary files are skipped.
 */
export function namesIn(tree, needles, pathspec) {
  if (needles.length === 0) return [];
  const where = tree.ref === null ? ["--cached"] : [tree.ref];
  const args = ["grep", "-I", "-o", "-z", "-F", ...needles.flatMap((needle) => ["-e", needle]), ...where, "--", ...pathspec];
  const run = spawnSync("git", ["-c", "core.quotePath=false", ...args], { maxBuffer: 2 ** 30, cwd: tree.cwd });
  // git grep exits 1 when nothing matches.
  if (run.status === 1) return [];
  if (run.status !== 0) throw new CannotRun(`git ${args.join(" ")}: ${run.stderr.toString().trim()}`);
  const prefix = tree.ref === null ? "" : `${tree.ref}:`;
  // Each match prints as `<path>\0<match>\n`, a commit's path after its `<ref>:`.
  return run.stdout
    .toString("utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const nul = line.indexOf("\0");
      return { path: line.slice(prefix.length, nul), match: line.slice(nul + 1) };
    });
}
