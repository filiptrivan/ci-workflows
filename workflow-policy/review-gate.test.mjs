// Pins that the Claude review gate files no issue: it reviews its pull request's own change. Its
// `arch_audit` lens filed `tech-debt` issues on a model's own judgment that older code was debt, and
// pacms-workspace#4689 (2026-12-10) removed it, since no person decided that work. So the gate gives
// its model no `gh issue` tool, and its prompt names no debt label.
//
// Two halves: the rule fails on the gate as it was, then it runs over the gate here.
//
//   node --test workflow-policy/review-gate.test.mjs

import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { effectiveWorkflows } from "./workflows.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

/** A `gh issue` tool the model may run, or a label that only a filed issue carries. */
const FILES_AN_ISSUE = /Bash\(gh issue|gh issue create|tech-debt|audit:claude/;

/** The gate's tool list and filing step before the lens went. */
const OLD_GATE = `
          claude_args: "--allowed-tools \\"Write,Bash(gh pr comment:*),Bash(gh issue create:*)\\""
            - Create with: \`gh issue create --label tech-debt --label audit:claude\`.
`;

test("the rule catches the gate that filed issues", () => {
  assert.match(OLD_GATE, FILES_AN_ISSUE);
});

test("the review gate, as it takes effect, files no issue", () => {
  // As it takes effect, so an edit waiting in `.afk/workflows/` counts.
  const gate = effectiveWorkflows(ROOT).find(({ name }) => name === "claude-gate.yml").text;
  assert.doesNotMatch(gate, FILES_AN_ISSUE);
});
