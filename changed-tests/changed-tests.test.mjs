// The tests of a change, as a repo's hand-over check asks for them: the command run in git
// checkouts written here.
//
//   node --test changed-tests/changed-tests.test.mjs

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

import { typesDeclaredIn } from "./changed-tests.mjs";

const COMMAND = fileURLToPath(new URL("./changed-tests.mjs", import.meta.url));
const made = [];
after(() => made.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

const git = (dir, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: dir, encoding: "utf8" }).trim();

/** Commits `files` in the repo at `dir`: its new HEAD. */
function commit(dir, files, message) {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  git(dir, "add", "--", ...Object.keys(files));
  git(dir, "commit", "--quiet", "-m", message);
  return git(dir, "rev-parse", "HEAD");
}

/** A repo of `files`, committed: its folder and its base commit. */
function repoOf(files) {
  const dir = mkdtempSync(join(tmpdir(), "changed-tests-"));
  made.push(dir);
  git(dir, "init", "--quiet");
  return { dir, base: commit(dir, files, "base") };
}

const run = (dir, ...args) => spawnSync(process.execPath, [COMMAND, ...args], { cwd: dir, encoding: "utf8" });

const CSHARP = {
  "Lib/Order.cs": "namespace Lib;\npublic class Order { }\n",
  "Lib/Weight.cs": "namespace Lib;\npublic record Weight;\n",
  "Lib/Unused.cs": "namespace Lib;\npublic class Unused { }\n",
  "Tests/Tests.csproj": "<Project />",
  "Tests/OrderTests.cs": "namespace Tests.Orders;\npublic class OrderTests { void T() => new Order(); }\n",
  "Tests/WeightTests.cs": "namespace Tests;\npublic class WeightTests { Weight W; }\n",
  "Tests/obj/Debug/Stale.cs": "namespace Tests;\npublic class StaleTests { Order O; }\n",
  "ApiTests/ApiTests.csproj": "<Project />",
  "ApiTests/OrderRouteTests.cs": "namespace ApiTests;\npublic class OrderRouteTests { Order O; }\n",
};
const PROJECTS = ["Tests/Tests.csproj", "ApiTests/ApiTests.csproj"];

test("the types a C# text declares, and not a word in a comment", () => {
  assert.deepEqual(typesDeclaredIn("namespace A;\n// a class that helps\npublic sealed partial class Policy { }\ninternal record struct Money;\npublic enum Kind { }\n"), ["Policy", "Money", "Kind"]);
});

test("dotnet prints each test project with a class naming a type of a changed C# file, and the filter of those classes", () => {
  const { dir, base } = repoOf(CSHARP);
  commit(dir, { "Lib/Order.cs": "namespace Lib;\npublic class Order { int Id; }\n", "readme.md": "orders\n" }, "an order's id");

  const out = run(dir, "dotnet", "--base", base, ...PROJECTS);

  assert.equal(out.status, 0, out.stderr);
  assert.equal(out.stdout, "Tests/Tests.csproj\tFullyQualifiedName~Tests.Orders.OrderTests\nApiTests/ApiTests.csproj\tFullyQualifiedName~ApiTests.OrderRouteTests\n");
});

test("dotnet runs a changed test file's own classes, and reads a project as a path from the folder it runs in", () => {
  const { dir, base } = repoOf(CSHARP);
  commit(dir, { "Tests/WeightTests.cs": "namespace Tests;\npublic class WeightTests { Weight W; int N; }\n" }, "a weight test");

  assert.equal(run(join(dir, "Tests"), "dotnet", "--base", base, "Tests.csproj").stdout, "Tests.csproj\tFullyQualifiedName~Tests.WeightTests\n");
});

test("dotnet prints nothing for a change no test names, one with no C# file, and one that deletes its C# file", () => {
  const { dir, base } = repoOf(CSHARP);
  commit(dir, { "Lib/Unused.cs": "namespace Lib;\npublic class Unused { int N; }\n", "readme.md": "orders\n" }, "an unused change");
  git(dir, "rm", "--quiet", "Lib/Weight.cs");
  git(dir, "commit", "--quiet", "-m", "no weight");

  const out = run(dir, "dotnet", "--base", base, ...PROJECTS);

  assert.equal(out.status, 0, out.stderr);
  assert.equal(out.stdout, "");
});

const MODULES = {
  "scripts/lib/args.mjs": "export const args = 1;\n",
  "scripts/lib/run.mjs": 'import { args } from "./args.mjs";\nexport const run = args;\n',
  "scripts/lib/args.test.mjs": "import { args } from './args.mjs';\n",
  "scripts/ci/plan.mjs": 'import { run } from "../lib/run.mjs";\nexport const plan = run;\n',
  "scripts/ci/plan.test.mjs": 'import { plan } from "./plan.mjs";\n',
  "scripts/ci/data.test.mjs": 'const data = new URL("./data.json", import.meta.url);\n',
  "scripts/ci/data.json": "{}\n",
  "scripts/other/alone.test.mjs": "// imports nothing\n",
  "scripts/other/lazy.test.mjs": 'await import("../lib/run.mjs");\n',
  "docs/readme.md": "# a doc\n",
};
const TESTS = ["scripts/*/*.test.mjs"];

test("node prints the test files that import a changed file, through any number of modules, or are changed, sorted", () => {
  const rows = [
    [{ "scripts/lib/args.mjs": "export const args = 2;\n" }, "scripts/ci/plan.test.mjs\nscripts/lib/args.test.mjs\nscripts/other/lazy.test.mjs\n"],
    [{ "scripts/ci/data.json": "[]\n" }, "scripts/ci/data.test.mjs\n"],
    [{ "scripts/other/alone.test.mjs": "// still nothing\n", "docs/readme.md": "# the doc\n" }, "scripts/other/alone.test.mjs\n"],
    [{ "docs/readme.md": "# the doc\n" }, ""],
  ];
  for (const [change, expected] of rows) {
    const { dir, base } = repoOf(MODULES);
    commit(dir, change, "a change");
    assert.equal(run(dir, "node", "--base", base, ...TESTS).stdout, expected, Object.keys(change).join(" "));
  }
});

test("a wrong kind, no --base, or no project or pathspec is a usage error: exit 2", () => {
  const { dir, base } = repoOf(MODULES);

  for (const args of [["python", "--base", base, "x"], ["node", ...TESTS], ["dotnet", "--base", base]]) assert.equal(run(dir, ...args).status, 2, args.join(" "));
});
