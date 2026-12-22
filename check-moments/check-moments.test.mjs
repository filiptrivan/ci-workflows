// Pins which Pre-push checks each Check place runs (check-moments.mjs): one table, in memory, over a
// manifest with fast and slow checks and changed paths that reach some checks and not others.
//
//   node --test check-moments/check-moments.test.mjs

import assert from "node:assert/strict";
import { test } from "node:test";
import { checksAt, commandAt, PLACES, placesOf } from "./check-moments.mjs";

const MANIFEST = {
  checks: [
    { name: "backend", command: "lane_backend", reaches: ["^Backend/"], fast: false, docker: true, track: ".NET" },
    { name: "admin", command: "lane_admin", reaches: ["^Frontend/"], fast: false },
    { name: "contract", command: "run_contract", reaches: ["^Backend/"], fast: false },
    { name: "size cap", commands: { commit: "size --staged", push: "size --base origin/main" }, fast: true, ciWorkflows: true },
    { name: "pointer check", commands: { commit: "pointers --staged" }, fast: true },
    { name: "probe", command: "probe", reaches: ["^Backend/[^/]+$"], fast: true },
    { name: "build", command: "build --release", reaches: ["^Backend/"], fast: false, writes: ["^Backend/openapi/.*\\.json$"] },
    { name: "tests", command: "test_all", changeTests: "test_changed", fast: false },
    { name: "lint", commands: { commit: "lint --staged", push: "lint" }, fast: true },
  ],
};

const BACKEND = ["Backend/Business/Order.cs"];
const BACKEND_ROOT = ["Backend/Directory.Build.props"];
const DOCS = ["docs/readme.md"];

test("each place runs the checks the table names, each with its command for that place, in the manifest's order; nightly runs what the queue runs", () => {
  const rows = [
    ["commit", DOCS, ["size cap: size --staged", "pointer check: pointers --staged", "lint: lint --staged"]],
    ["commit", BACKEND, ["size cap: size --staged", "pointer check: pointers --staged", "lint: lint --staged"]],
    ["commit", BACKEND_ROOT, ["size cap: size --staged", "pointer check: pointers --staged", "probe: probe", "lint: lint --staged"]],
    ["commit", ["Frontend/a.ts", ...BACKEND], ["size cap: size --staged", "pointer check: pointers --staged", "lint: lint --staged"]],
    ["close", DOCS, ["size cap: size --base origin/main", "tests: test_changed", "lint: lint"]],
    ["close", BACKEND_ROOT, ["size cap: size --base origin/main", "probe: probe", "tests: test_changed", "lint: lint"]],
    ["queue", DOCS, ["size cap: size --base origin/main", "tests: test_all", "lint: lint"]],
    ["queue", BACKEND, ["backend: lane_backend", "contract: run_contract", "size cap: size --base origin/main", "build: build --release", "tests: test_all", "lint: lint"]],
    ["queue", BACKEND_ROOT, ["backend: lane_backend", "contract: run_contract", "size cap: size --base origin/main", "probe: probe", "build: build --release", "tests: test_all", "lint: lint"]],
  ];
  for (const [place, paths, expected] of rows) {
    const got = checksAt(MANIFEST, place, paths).map(({ name, command }) => `${name}: ${command}`);
    assert.deepEqual(got, expected, `${place} on ${paths.join(" ")}`);
  }
  assert.deepEqual(checksAt(MANIFEST, "nightly", BACKEND), checksAt(MANIFEST, "queue", BACKEND));
});

test("a check keeps its other fields, and one with no `fast` is slow, so no commit runs it", () => {
  const [backend] = checksAt(MANIFEST, "queue", BACKEND);
  assert.deepEqual(backend, { ...MANIFEST.checks[0] });
  const unmarked = { checks: [{ name: "old", command: "old" }] };
  assert.deepEqual(checksAt(unmarked, "commit", DOCS), [], "a check with no `fast` is slow, and no commit runs it");
  assert.deepEqual(checksAt(unmarked, "queue", DOCS).map(({ name }) => name), ["old"]);
});

test("a row's writes is read, and kept with the row; writes that are no list of regular expressions refuse the manifest at every place", () => {
  const build = checksAt(MANIFEST, "queue", BACKEND).find(({ name }) => name === "build");
  assert.deepEqual(build.writes, ["^Backend/openapi/.*\\.json$"]);
  for (const writes of ["^Backend/openapi/", [], ["^Backend/["], [7]]) {
    const manifest = { checks: [{ name: "build", command: "build", writes }] };
    for (const place of PLACES) assert.throws(() => checksAt(manifest, place, BACKEND), /check build's writes\b/, `${JSON.stringify(writes)} at ${place}`);
  }
});

test("commandAt gives a check's one command at every place it runs at, or its bash for the place, else null; placesOf names those places; an unknown place throws", () => {
  assert.equal(commandAt({ command: "x" }, "queue"), "x");
  assert.equal(commandAt({ command: "x" }, "commit"), null, "a slow check runs at no commit");
  assert.equal(commandAt({ commands: { commit: "c" }, fast: true }, "commit"), "c");
  assert.equal(commandAt({ commands: { commit: "c" }, fast: true }, "close"), null);
  assert.deepEqual(placesOf({ commands: { commit: "c", push: "p" }, fast: true }), ["commit", "close", "queue", "nightly"]);
  assert.deepEqual(placesOf({ commands: { commit: "c" }, fast: true }), ["commit"]);
  assert.deepEqual(placesOf({ command: "x" }), ["queue", "nightly"], "a slow check waits for the queue");
  assert.deepEqual(placesOf({ command: "x", changeTests: "t" }), ["close", "queue", "nightly"]);
  assert.throws(() => commandAt({ command: "x" }, "lunch"), /no place lunch; the places are commit, close, queue, nightly/);
  assert.throws(() => checksAt(MANIFEST, "lunch", DOCS), /no place lunch/);
  // `push` names a bash of a check's `commands`, never a place (umbrella ADR 0334 decision 1).
  for (const gone of ["factory-commit", "push", "hand-over"]) assert.throws(() => commandAt({ command: "x" }, gone), new RegExp(`no place ${gone}`));
});
