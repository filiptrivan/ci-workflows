// Pins which Pre-push checks each moment runs (check-moments.mjs): one table, in memory, over a
// manifest with fast and slow checks and changed paths that reach some checks and not others.
//
//   node --test check-moments/check-moments.test.mjs

import assert from "node:assert/strict";
import { test } from "node:test";
import { checksAt, commandAt, MOMENTS } from "./check-moments.mjs";

const MANIFEST = {
  checks: [
    { name: "backend", command: "lane_backend", reaches: ["^Backend/"], hook: true, fast: false, docker: true, track: ".NET" },
    { name: "admin", command: "lane_admin", reaches: ["^Frontend/"], hook: true, fast: false },
    { name: "contract", command: "run_contract", reaches: ["^Backend/"], fast: false },
    { name: "size cap", commands: { commit: "size --staged", push: "size --base origin/main" }, fast: true, ciWorkflows: true },
    { name: "pointer check", commands: { commit: "pointers --staged" }, fast: true },
    { name: "probe", command: "probe", reaches: ["^Backend/[^/]+$"], fast: true },
    { name: "build", command: "build --release", reaches: ["^Backend/"], fast: false, writes: ["^Backend/openapi/.*\\.json$"] },
    { name: "tests", command: "test_all", fast: false, hook: true },
    { name: "lint", commands: { commit: "lint --staged", push: "lint" }, fast: true },
  ],
};

const BACKEND = ["Backend/Business/Order.cs"];
const BACKEND_ROOT = ["Backend/Directory.Build.props"];
const DOCS = ["docs/readme.md"];

test("each moment runs the checks the table names, each with its command for that moment, in the manifest's order", () => {
  const rows = [
    ["factory-commit", DOCS, ["size cap: size --staged", "pointer check: pointers --staged", "lint: lint --staged"]],
    ["factory-commit", BACKEND_ROOT, ["size cap: size --staged", "pointer check: pointers --staged", "probe: probe", "lint: lint --staged"]],
    ["commit", DOCS, ["size cap: size --staged", "pointer check: pointers --staged", "tests: test_all", "lint: lint --staged"]],
    ["commit", BACKEND, ["backend: lane_backend", "size cap: size --staged", "pointer check: pointers --staged", "tests: test_all", "lint: lint --staged"]],
    ["commit", BACKEND_ROOT, ["backend: lane_backend", "size cap: size --staged", "pointer check: pointers --staged", "probe: probe", "tests: test_all", "lint: lint --staged"]],
    ["commit", ["Frontend/a.ts", ...BACKEND], ["backend: lane_backend", "admin: lane_admin", "size cap: size --staged", "pointer check: pointers --staged", "tests: test_all", "lint: lint --staged"]],
    ["close", DOCS, ["tests: test_all"]],
    ["close", BACKEND, ["backend: lane_backend", "tests: test_all"]],
    ["close", ["Frontend/a.ts"], ["admin: lane_admin", "tests: test_all"]],
    ["push", DOCS, ["size cap: size --base origin/main", "tests: test_all", "lint: lint"]],
    ["push", BACKEND, ["backend: lane_backend", "contract: run_contract", "size cap: size --base origin/main", "build: build --release", "tests: test_all", "lint: lint"]],
    ["push", BACKEND_ROOT, ["backend: lane_backend", "contract: run_contract", "size cap: size --base origin/main", "probe: probe", "build: build --release", "tests: test_all", "lint: lint"]],
  ];
  for (const [moment, paths, expected] of rows) {
    const got = checksAt(MANIFEST, moment, paths).map(({ name, command }) => `${name}: ${command}`);
    assert.deepEqual(got, expected, `${moment} on ${paths.join(" ")}`);
  }
});

test("a check keeps its other fields, and one with no `fast` is slow", () => {
  const [backend] = checksAt(MANIFEST, "close", BACKEND);
  assert.deepEqual(backend, { ...MANIFEST.checks[0] });
  const unmarked = { checks: [{ name: "old", command: "old", hook: true }] };
  assert.deepEqual(checksAt(unmarked, "factory-commit", DOCS), []);
  assert.deepEqual(checksAt(unmarked, "close", DOCS).map(({ name }) => name), ["old"]);
});

test("a row's writes is read, and kept with the row; writes that are no list of regular expressions refuse the manifest at every moment", () => {
  const build = checksAt(MANIFEST, "push", BACKEND).find(({ name }) => name === "build");
  assert.deepEqual(build.writes, ["^Backend/openapi/.*\\.json$"]);
  for (const writes of ["^Backend/openapi/", [], ["^Backend/["], [7]]) {
    const manifest = { checks: [{ name: "build", command: "build", writes }] };
    for (const moment of MOMENTS) assert.throws(() => checksAt(manifest, moment, BACKEND), /check build's writes\b/, `${JSON.stringify(writes)} at ${moment}`);
  }
});

test("commandAt gives a check's one command at every moment, or the command it names for that moment, else null, and an unknown moment throws", () => {
  assert.equal(commandAt({ command: "x" }, "close"), "x");
  assert.equal(commandAt({ commands: { commit: "c" } }, "factory-commit"), "c");
  assert.equal(commandAt({ commands: { commit: "c" } }, "push"), null);
  assert.throws(() => commandAt({ command: "x" }, "lunch"), /no moment lunch; the moments are factory-commit, commit, close, push/);
  assert.throws(() => checksAt(MANIFEST, "lunch", DOCS), /no moment lunch/);
  assert.deepEqual(MOMENTS, ["factory-commit", "commit", "close", "push"]);
  assert.throws(() => checksAt(MANIFEST, "hand-over", DOCS), /no moment hand-over/);
});
