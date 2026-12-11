// The Ratchet module: each code rule of a repo comes in through it (spec pacms-workspace#4728). A rule
// gives its breaks, and the module judges a change against its merge-base. No list of breaks lives in a
// repo: the merge-base holds the known breaks.
//
// This file builds the exact kind of rule. An exact rule gives the breaks of a tree, as a Map from each
// break's id to its value (a file's size, a mark's line). The module reads them on the merge-base and on
// the change. A new break is an id that only the change has, and the module refuses it. A break the
// merge-base holds passes, also when its value grows. A fixed break that comes back is new, since the
// merge-base no longer holds it. Where the change has more than one merge-base (a merge commit's
// parents), a break that any of them holds is known.
//
// The breaks of a rule grow only in the commit that tightens the rule. A rule says which new break its
// tightening brings (`tightens`), and the module admits only that one. So no hand edit moves a Ratchet
// back, and nothing absorbs a new break.
//
// The git reads of the merge-base and the change: trees.mjs. A rule's own reads: its own folder
// (size-cap/size-cap.mjs, the first rule).

/**
 * The judgment of each of `rules` on a change, in order: a rule's `judge` below, given its breaks on
 * each of `bases` and on `change`, which are the rule's readings of the trees. Each rule declares
 * `{ name, kind: "exact", breaks(reading, { bases }), … }`: `breaks` gives the Map of its breaks on
 * one tree. A rule whose break is a fact of one tree ignores `bases`, which is empty for a
 * merge-base itself; a rule whose break is relative to the merge-base (a widened cap) reads them.
 */
export function judgeTrees(rules, { change, bases }) {
  return rules.map((rule) => {
    if (rule.kind !== "exact") throw new Error(`${rule.name}: the Ratchet module judges the exact kind only, not ${rule.kind}`);
    return judge(rule, { bases: bases.map((base) => rule.breaks(base, { bases: [] })), change: rule.breaks(change, { bases }) });
  });
}

/**
 * The judgment of `rule` on a change: `{ pass, lines, refused, admitted }`.
 *
 * - `rule`: `{ name, fix(id, value), onBase(id), tightens?(id, value) }`. `name` opens each line.
 *   `fix` gives the rule's fix text for a break. `onBase` gives what the merge-base holds at the break's
 *   id, in words ("19,000 bytes", "no such file"). `tightens` is true for a new break that the change's
 *   own tightening of the rule brings.
 * - `bases`: the breaks of each merge-base, each a Map from id to value.
 * - `change`: the breaks of the change, a Map from id to value.
 *
 * `refused` and `admitted` hold each new break as `{ id, value, onBase }`, sorted by id. `lines` holds
 * one block of text for each: `<name>: <id> is <value>; on the merge-base: <onBase>.`, then the fix.
 */
export function judge(rule, { bases, change }) {
  const known = (id) => bases.some((breaks) => breaks.has(id));
  const fresh = [...change]
    .filter(([id]) => !known(id))
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([id, value]) => ({ id, value, onBase: rule.onBase(id) }));
  const admitted = fresh.filter(({ id, value }) => rule.tightens?.(id, value) === true);
  const refused = fresh.filter((each) => !admitted.includes(each));
  const header = ({ id, value, onBase }) => `${rule.name}: ${id} is ${value}; on the merge-base: ${onBase}.`;
  const lines = [
    ...refused.map((each) => `${header(each)}\n\n${rule.fix(each.id, each.value)}\n`),
    ...admitted.map((each) => `${header(each)} Admitted: this change tightens the rule.\n`),
  ];
  return { pass: refused.length === 0, lines, refused, admitted };
}
