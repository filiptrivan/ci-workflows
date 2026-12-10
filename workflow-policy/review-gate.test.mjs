// Pins what the Claude review gate may do: review its pull request's own change, and file no issue.
// A model's own judgment that some older code is debt is not work a person decided, so the gate
// gets no `gh issue` tool and its prompt asks for no issue.
//
//   node --test workflow-policy/review-gate.test.mjs

import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { effectiveWorkflows } from "./workflows.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
// As it takes effect, so an edit waiting in `.afk/workflows/` counts.
const gate = effectiveWorkflows(ROOT).find(({ name }) => name === "claude-gate.yml").text;

test("the review gate gives its model no gh issue tool", () => {
  assert.doesNotMatch(gate, /Bash\(gh issue/);
});

test("the review gate's prompt asks for no issue and no debt label", () => {
  assert.doesNotMatch(gate, /gh issue create/);
  assert.doesNotMatch(gate, /tech-debt|audit:claude/);
});

test("the review gate has no arch_audit lens", () => {
  assert.doesNotMatch(gate, /arch_audit|ARCH AUDIT/);
});
