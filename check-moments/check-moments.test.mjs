// Pins which Pre-push checks each moment runs (check-moments.mjs): one table, in memory, over a
// manifest with fast and slow checks and changed paths that reach some checks and not others.
//
//   node --test check-moments/check-moments.test.mjs

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { checksAt, commandAt, MOMENTS } from "./check-moments.mjs";

const MANIFEST = {
  checks: [
    { name: "backend", command: "lane_backend", reaches: ["^Backend/"], fast: false, docker: true, track: ".NET" },
    { name: "admin", command: "lane_admin", reaches: ["^Frontend/"], fast: false },
    { name: "contract", command: "run_contract", reaches: ["^Backend/"], fast: false },
    { name: "size cap", commands: { commit: "size --staged", push: "size --base origin/main" }, fast: true, ciWorkflows: true },
    { name: "pointer check", commands: { commit: "pointers --staged" }, fast: true },
    { name: "probe", command: "probe", reaches: ["^Backend/[^/]+$"], fast: true },
    { name: "build", commands: { "hand-over": "build --release" }, reaches: ["^Backend/"], fast: false, handOver: true, writes: ["^Backend/openapi/.*\\.json$"] },
    { name: "tests", command: "test_all", commands: { "hand-over": "test_changed" }, fast: false, handOver: true },
    { name: "lint", commands: { commit: "lint --staged", push: "lint" }, fast: true, handOver: true },
  ],
};

const BACKEND = ["Backend/Business/Order.cs"];
const BACKEND_ROOT = ["Backend/Directory.Build.props"];
const DOCS = ["docs/readme.md"];

test("each moment runs the checks the table names, each with its command for that moment, in the manifest's order", () => {
  const rows = [
    ["commit", DOCS, ["size cap: size --staged", "pointer check: pointers --staged", "lint: lint --staged"]],
    ["commit", BACKEND, ["size cap: size --staged", "pointer check: pointers --staged", "lint: lint --staged"]],
    ["commit", BACKEND_ROOT, ["size cap: size --staged", "pointer check: pointers --staged", "probe: probe", "lint: lint --staged"]],
    ["commit", ["Frontend/a.ts", ...BACKEND], ["size cap: size --staged", "pointer check: pointers --staged", "lint: lint --staged"]],
    ["hand-over", DOCS, ["tests: test_changed", "lint: lint"]],
    ["hand-over", BACKEND, ["build: build --release", "tests: test_changed", "lint: lint"]],
    ["push", DOCS, ["size cap: size --base origin/main", "tests: test_all", "lint: lint"]],
    ["push", BACKEND, ["backend: lane_backend", "contract: run_contract", "size cap: size --base origin/main", "tests: test_all", "lint: lint"]],
    ["push", BACKEND_ROOT, ["backend: lane_backend", "contract: run_contract", "size cap: size --base origin/main", "probe: probe", "tests: test_all", "lint: lint"]],
  ];
  for (const [moment, paths, expected] of rows) {
    const got = checksAt(MANIFEST, moment, paths).map(({ name, command }) => `${name}: ${command}`);
    assert.deepEqual(got, expected, `${moment} on ${paths.join(" ")}`);
  }
});

test("a commit runs exactly the fast checks its paths reach, each with its commit command, and a check keeps its other fields", () => {
  for (const paths of [DOCS, BACKEND, BACKEND_ROOT, ["Frontend/a.ts", ...BACKEND]]) {
    const fast = MANIFEST.checks.filter(({ fast, reaches }) => fast && (!reaches || paths.some((path) => reaches.some((pattern) => new RegExp(pattern).test(path)))));
    assert.deepEqual(checksAt(MANIFEST, "commit", paths).map(({ name }) => name), fast.filter((check) => commandAt(check, "commit")).map(({ name }) => name), paths.join(" "));
  }
  const [backend] = checksAt(MANIFEST, "push", BACKEND);
  assert.deepEqual(backend, { ...MANIFEST.checks[0] });
  const unmarked = { checks: [{ name: "old", command: "old" }] };
  assert.deepEqual(checksAt(unmarked, "commit", DOCS), [], "a check with no `fast` is slow, and no commit runs it");
  assert.deepEqual(checksAt(unmarked, "push", DOCS).map(({ name }) => name), ["old"]);
});

test("hand-over gives exactly the rows marked handOver, each with its own hand-over command, else its push command, else its one command", () => {
  const marked = (row) => ({ name: "row", handOver: true, ...row });
  assert.equal(commandAt(marked({ command: "all", commands: { "hand-over": "changed" } }), "hand-over"), "changed");
  assert.equal(commandAt(marked({ commands: { commit: "c", push: "p" } }), "hand-over"), "p");
  assert.equal(commandAt(marked({ command: "all" }), "hand-over"), "all");
  assert.equal(commandAt(marked({ commands: { commit: "c" } }), "hand-over"), null);
  assert.equal(commandAt({ name: "row", command: "all" }, "hand-over"), null, "an unmarked row runs at no hand-over");
  assert.equal(commandAt(marked({ command: "all", commands: { "hand-over": "changed" } }), "push"), "all", "beside a command, the hand-over command is the hand-over's alone");
  assert.equal(commandAt(marked({ command: "all", commands: { "hand-over": "changed" } }), "commit"), "all");
});

test("a row's writes is read, and kept with the row; writes that are no list of regular expressions, or a hand-over command on a row not marked, refuse the manifest at every moment", () => {
  const [build] = checksAt(MANIFEST, "hand-over", BACKEND);
  assert.deepEqual(build.writes, ["^Backend/openapi/.*\\.json$"]);
  for (const writes of ["^Backend/openapi/", [], ["^Backend/["], [7]]) {
    const manifest = { checks: [{ name: "build", command: "build", handOver: true, writes }] };
    for (const moment of MOMENTS) assert.throws(() => checksAt(manifest, moment, BACKEND), /check build's writes\b/, `${JSON.stringify(writes)} at ${moment}`);
  }
  const unmarked = { checks: [{ name: "build", command: "build", commands: { "hand-over": "build --release" } }] };
  assert.throws(() => checksAt(unmarked, "push", BACKEND), /check build\b.*\bhand-over\b.*"handOver"/);
});

test("commandAt gives a check's one command at every moment, or the command it names for that moment, else null, and an unknown moment throws", () => {
  assert.equal(commandAt({ command: "x" }, "push"), "x");
  assert.equal(commandAt({ commands: { commit: "c" } }, "commit"), "c");
  assert.equal(commandAt({ commands: { commit: "c" } }, "push"), null);
  assert.throws(() => commandAt({ command: "x" }, "lunch"), /no moment lunch; the moments are commit, hand-over, push/);
  assert.throws(() => checksAt(MANIFEST, "lunch", DOCS), /no moment lunch/);
  for (const gone of ["factory-commit", "close"]) assert.throws(() => commandAt({ command: "x" }, gone), new RegExp(`no moment ${gone}`));
  assert.deepEqual(MOMENTS, ["commit", "hand-over", "push"]);
});

// This repo's own manifest (ticket pacms-workspace#5585): its tests are short, so the hand-over runs
// every one of them, and the size cap, whichever file a change touches.
test("this repo's own manifest runs every check at the hand-over, for a check's change and for a workflow's", () => {
  const own = JSON.parse(readFileSync(new URL("../.pre-push-checks.json", import.meta.url), "utf8"));
  const all = own.checks.map(({ name }) => name);

  for (const paths of [["check-moments/check-moments.mjs"], [".github/workflows/test.yml"]]) {
    assert.deepEqual(checksAt(own, "hand-over", paths).map(({ name }) => name), all, paths[0]);
  }
});
