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

/**
 * The value `value` of the option `option`, `<key>=<commit>`, as `[key, commit]`. The key ends at
 * the last `=`, since a commit holds none. A value of another form throws.
 */
function pairOf(option, form, value) {
  const at = value?.lastIndexOf("=") ?? -1;
  if (at <= 0 || at === value.length - 1) throw new SiblingTreeError(`${option} takes ${form}, not ${value ?? "nothing"}`);
  return [value.slice(0, at), value.slice(at + 1)];
}

/** The `--sibling-tree` value `value`, `<name>=<commit>`, as `[name, commit]`; a value of another form throws. */
export const siblingTreeOf = (value) => pairOf("--sibling-tree", "<name>=<commit>", value);

/**
 * The `--clone-at` value `value`, `<dir>=<commit>`, as `[dir, commit]`. `dir` is the clone's real
 * path, since the check compares a sibling's real path with it. A value of another form throws, and
 * so does a dir that is not there.
 */
export function cloneTreeOf(value) {
  const [dir, commit] = pairOf("--clone-at", "<dir>=<commit>", value);
  if (!existsSync(dir)) throw new SiblingTreeError(`--clone-at ${value}: no directory ${dir}`);
  return [realpathSync(dir), commit];
}
