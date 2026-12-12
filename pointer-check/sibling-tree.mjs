// A sibling read at a tree that --sibling-tree names, or that --clone-at names for its clone, in
// place of its checkout. A caller that merges a change in two repos gives each sibling its merged
// tree: the tree that the same change brings. Then a change in two repos passes, though the sibling's checkout and origin lack it.
// Given no tree, the check reads a sibling in its checkout, as before.
//
// The check reads the tree from the clone's own objects, through the tree mode (tree.mjs). So a
// draft in the clone's working tree never counts. "Tracked" means what the tree holds. This
// includes an ignored file that the tree tracks.

import { existsSync, realpathSync } from "node:fs";

/** A sibling tree that cannot be read: the run stops, so the command exits 2, never 1. */
export class SiblingTreeError extends Error {}

/** The `--sibling-tree` value `value`, `<name>=<commit>`, as `[name, commit]`; a value of another form throws. */
export function siblingTreeOf(value) {
  const at = value?.indexOf("=") ?? -1;
  if (at <= 0 || at === value.length - 1) throw new SiblingTreeError(`--sibling-tree takes <name>=<commit>, not ${value ?? "nothing"}`);
  return [value.slice(0, at), value.slice(at + 1)];
}

/**
 * The `--clone-at` value `value`, `<dir>=<commit>`, as `[dir, commit]`, `dir` the clone's real path,
 * as a sibling's path is compared with it; a value of another form, or a dir that is not there, throws.
 */
export function cloneTreeOf(value) {
  const at = value?.lastIndexOf("=") ?? -1;
  if (at <= 0 || at === value.length - 1) throw new SiblingTreeError(`--clone-at takes <dir>=<commit>, not ${value ?? "nothing"}`);
  const dir = value.slice(0, at);
  if (!existsSync(dir)) throw new SiblingTreeError(`--clone-at ${value}: no directory ${dir}`);
  return [realpathSync(dir), value.slice(at + 1)];
}
