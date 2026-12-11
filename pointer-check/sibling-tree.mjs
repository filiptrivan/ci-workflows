// A sibling read at a tree that --sibling-tree names, in place of its checkout. A caller that
// merges a change in two repos gives each sibling its merged tree: the tree that the same change
// brings. Then a change in two repos passes, though the sibling's checkout and origin lack it.
// Given no tree, the check reads a sibling in its checkout, as before.
//
// The check reads the tree from the clone's own objects, through the tree mode (tree.mjs), with
// no scratch directory. So a draft in the clone's working tree never counts, and "tracked" means
// what the tree holds, an ignored file that the tree tracks included.

/** A sibling tree that cannot be read: the run stops, so the command exits 2, never 1. */
export class SiblingTreeError extends Error {}

/** The `--sibling-tree` value `value`, `<name>=<commit>`, as `[name, commit]`; a value of another form throws. */
export function siblingTreeOf(value) {
  const at = value?.indexOf("=") ?? -1;
  if (at <= 0 || at === value.length - 1) throw new SiblingTreeError(`--sibling-tree takes <name>=<commit>, not ${value ?? "nothing"}`);
  return [value.slice(0, at), value.slice(at + 1)];
}
