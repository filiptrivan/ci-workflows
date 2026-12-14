// Pins the Ratchet module's judge: a rule's breaks on its merge-bases and on the change go in, and
// what it refuses and prints comes out (spec pacms-workspace#4728, "Testing Decisions"). The trees
// behind the breaks are the rules' own tests' (size-cap/size-cap.test.mjs).
//
//   node --test ratchet/ratchet.test.mjs

import assert from "node:assert/strict";
import { test } from "node:test";

import { judge, judgeTrees } from "./ratchet.mjs";

const rule = {
  name: "a rule",
  fix: (id) => `Fix ${id}.`,
  onBase: (id) => (id === "grown" ? "1" : "none"),
  tightens: (id) => id === "tightened",
};

test("only a break that no merge-base holds is refused, each with its value, its merge-base value and the fix", () => {
  const judged = judge(rule, { bases: [new Map([["old", "5"]])], change: new Map([["old", "9"], ["zeta", "3"], ["grown", "2"]]) });

  assert.equal(judged.pass, false);
  assert.deepEqual(judged.lines, ["a rule: grown is 2; on the merge-base: 1.\n\nFix grown.\n", "a rule: zeta is 3; on the merge-base: none.\n\nFix zeta.\n"]);
});

test("a break that any merge-base of a merge holds is known; a change with no new break passes", () => {
  const judged = judge(rule, { bases: [new Map([["ours", "1"]]), new Map([["theirs", "1"]])], change: new Map([["ours", "1"], ["theirs", "1"]]) });

  assert.deepEqual(judged, { pass: true, lines: [], refused: [], admitted: [] });
});

test("a new break passes only when the rule says the change's own tightening brings it, and its line says so", () => {
  const judged = judge(rule, { bases: [new Map()], change: new Map([["tightened", "4"]]) });

  assert.equal(judged.pass, true);
  assert.deepEqual(judged.lines, ["a rule: tightened is 4; on the merge-base: none. Admitted: this change tightens the rule.\n"]);
});

test("a new break passes when the rule admits it, and its line gives the rule's reason", () => {
  const judged = judge({ ...rule, admits: (id) => (id === "fell" ? "a test went on purpose" : null) }, { bases: [new Map()], change: new Map([["fell", "50 %"], ["other", "1"]]) });

  assert.equal(judged.pass, false);
  assert.deepEqual(judged.admitted.map(({ id }) => id), ["fell"]);
  assert.equal(judged.lines[1], "a rule: fell is 50 %; on the merge-base: none. Admitted: a test went on purpose.\n");
});

test("with no merge-base, every break is new", () => {
  assert.equal(judge(rule, { bases: [], change: new Map([["old", "5"]]) }).refused.length, 1);
});

test("judgeTrees reads each rule's breaks on every merge-base and on the change, and judges the exact kind only", () => {
  const reads = [];
  const exact = { ...rule, kind: "exact", breaks: (tree, { bases }) => (reads.push([tree, bases.length]), new Map(tree === "change" ? [["old", "5"], ["zeta", "3"]] : [["old", "5"]])) };

  const [judged] = judgeTrees([exact], { change: "change", bases: ["base"] });

  assert.deepEqual(reads, [["base", 0], ["change", 1]]);
  assert.deepEqual(judged.refused.map(({ id }) => id), ["zeta"]);
  assert.throws(() => judgeTrees([{ ...exact, kind: "measured" }], { change: "change", bases: [] }), /judges the exact kind only, not measured/);
});
