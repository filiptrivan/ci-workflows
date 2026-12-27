// Pins that each tool's red output, as the tool printed it on 2026-12-13 (vitest 4.1.9, tsc 5,
// ESLint 9, dotnet test on .NET 10 with xunit 2.9, Karma 6.4 under `ng test`, turbo 2.9.3), gives
// its Failing items, and that run.mjs prints them on a red and keeps the command's exit code.
//
//   node --test failing-items/*.test.mjs

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

import { FAILING_ITEM_PREFIX, outputReader, trxItems } from "./readers.mjs";
import { itemsOfRun, parseArguments } from "./run.mjs";

const RUN = join(dirname(fileURLToPath(import.meta.url)), "run.mjs");
const ESC = "\x1b";

/** The items `lines` give, each read from the folder `base`, in a repo at /repo. */
function itemsOf(lines, { base = "/repo", karma = null } = {}) {
  const read = outputReader({ root: "/repo", karma });
  return lines.flatMap((line) => read(line, base));
}

test("an MSBuild error gives a compiler item by file and code, its project's tail dropped", () => {
  const line = "/repo/Spiderly.Shared.Tests/ZzRedTests.cs(8,44): error CS0103: The name 'NoSuchThing' does not exist in the current context [/repo/Spiderly.Shared.Tests/Spiderly.Shared.Tests.csproj]";

  assert.deepEqual(itemsOf([line]), [{ kind: "compiler", file: "Spiderly.Shared.Tests/ZzRedTests.cs", name: "CS0103", line: 8, message: "The name 'NoSuchThing' does not exist in the current context" }]);
});

test("tsc's error, plain from its package's folder and pretty as ng test colours it, gives a compiler item from the repo's root", () => {
  const plain = "src/zz-broken.ts(1,14): error TS2322: Type 'string' is not assignable to type 'number'.";
  const pretty = `Error: ${ESC}[96mprojects/spiderly/src/lib/zz-red.spec.ts${ESC}[0m:${ESC}[93m3${ESC}[0m:${ESC}[93m11${ESC}[0m - ${ESC}[91merror${ESC}[0m${ESC}[90m TS2322: ${ESC}[0mType 'string' is not assignable to type 'number'.`;

  assert.deepEqual(itemsOf([plain], { base: "/repo/packages/shared" }), [{ kind: "compiler", file: "packages/shared/src/zz-broken.ts", name: "TS2322", line: 1, message: "Type 'string' is not assignable to type 'number'." }]);
  assert.deepEqual(itemsOf([pretty], { base: "/repo/Angular" }), [{ kind: "compiler", file: "Angular/projects/spiderly/src/lib/zz-red.spec.ts", name: "TS2322", line: 3, message: "Type 'string' is not assignable to type 'number'." }]);
});

test("an ESLint stylish report gives a file item for each finding, named by its rule, and nothing after the report", () => {
  const lines = [
    "",
    "/repo/packages/shared/src/zz-broken.ts",
    "  2:5  error    'unusedThing' is never reassigned. Use 'const' instead                                  prefer-const",
    "  2:5  warning  'unusedThing' is assigned a value but never used. Allowed unused vars must match /^_/u  unused-imports/no-unused-vars",
    "",
    "✖ 2 problems (1 error, 1 warning)",
    "  3:1  error  a line past the report",
  ];

  assert.deepEqual(itemsOf(lines), [
    { kind: "file", file: "packages/shared/src/zz-broken.ts", name: "prefer-const", line: 2, message: "'unusedThing' is never reassigned. Use 'const' instead" },
    { kind: "file", file: "packages/shared/src/zz-broken.ts", name: "unused-imports/no-unused-vars", line: 2, message: "'unusedThing' is assigned a value but never used. Allowed unused vars must match /^_/u" },
  ]);
});

test("an actionlint finding gives a file item for each rule a workflow breaks, and its snippet lines none", () => {
  // actionlint 1.7.12's output on a broken workflow (2026-12-22), its long messages cut.
  const lines = [
    '.github/workflows/bad.yml:9:35: "github.event.head_commit.message" is potentially untrusted. avoid using it directly in inline scripts. [expression]',
    "  |",
    "9 |       - run: echo $FOO | grep ${{ github.event.head_commit.message }}",
    "  |                                   ^~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~",
    '.github/workflows/bad.yml:12:11: input "nope" is not defined in action "actions/checkout@v4". available inputs are "clean", "ref" [action]',
    "   |",
    "12 |           nope: 1",
  ];

  assert.deepEqual(itemsOf(lines), [
    { kind: "file", file: ".github/workflows/bad.yml", name: "actionlint expression", line: 9, message: '"github.event.head_commit.message" is potentially untrusted. avoid using it directly in inline scripts.' },
    { kind: "file", file: ".github/workflows/bad.yml", name: "actionlint action", line: 12, message: 'input "nope" is not defined in action "actions/checkout@v4". available inputs are "clean", "ref"' },
  ]);
});

test("a vitest failure gives a test item by file and full name, and a file that cannot load gives a file item", () => {
  const lines = [
    " ❯ |node| __tests__/zz/zz-red.test.ts (2 tests | 1 failed) 37ms",
    "     × fails one > two 28ms",
    " FAIL  |node| __tests__/zz/zz-load.test.ts [ __tests__/zz/zz-load.test.ts ]",
    " FAIL  |node| __tests__/zz/zz-red.test.ts > a group > fails one > two",
    " FAIL  |browser (chromium)| src/cart.test.tsx > the cart > adds a gift",
  ];

  assert.deepEqual(itemsOf(lines, { base: "/repo/packages/storefront-core" }), [
    { kind: "file", file: "packages/storefront-core/__tests__/zz/zz-load.test.ts", name: "vitest", message: "the file failed outside any test" },
    { kind: "test", file: "packages/storefront-core/__tests__/zz/zz-red.test.ts", name: "a group > fails one > two" },
    { kind: "test", file: "packages/storefront-core/src/cart.test.tsx", name: "the cart > adds a gift" },
  ]);
});

test("a Karma failure gives a test item in the Karma project's folder, and only when the run names that folder", () => {
  const lines = [
    `${ESC}[1A${ESC}[2K${ESC}[31mChrome Headless 147.0.0.0 (Linux x86_64) Zz outer inner fails here FAILED${ESC}[39m`,
    `Chrome Headless 147.0.0.0 (Linux x86_64): Executed 193 of 275${ESC}[31m (1 FAILED)${ESC}[39m (0 secs / 9.81 secs)`,
    "TOTAL: 1 FAILED, 274 SUCCESS",
  ];

  assert.deepEqual(itemsOf(lines, { karma: "Angular/projects/spiderly" }), [{ kind: "test", file: "Angular/projects/spiderly", name: "Zz outer inner fails here" }]);
  assert.deepEqual(itemsOf(lines), []);
});

test("a line already in the form is read as it is, and a broken one or one off the form is dropped", () => {
  const item = { kind: "file", file: "apps/rs/content/a.mdx", name: "mdx dashes", line: 3 };
  const offTheForm = [
    { kind: "lint", file: "a.ts", name: "x" },
    { kind: "file", name: "x" },
    { kind: "check", file: "a.ts", name: "x" },
    { kind: "test", file: "a.ts", name: "" },
    { kind: "file", file: "a.ts", name: "x", line: 0 },
    { kind: "file", file: "a.ts", name: "x", message: 3 },
  ];
  const lines = [item, ...offTheForm].map((each) => `${FAILING_ITEM_PREFIX}${JSON.stringify(each)}`);

  assert.deepEqual(itemsOf([...lines, `${FAILING_ITEM_PREFIX}{"kind":`]), [item]);
});

const TRX = `<?xml version="1.0" encoding="utf-8"?>
<TestRun xmlns="http://microsoft.com/schemas/VisualStudio/TeamTest/2010">
  <Results>
    <UnitTestResult executionId="e1" testId="t1" testName="Spiderly.Shared.Tests.ZzRedTests.Fails" outcome="Failed">
      <Output>
        <ErrorInfo>
          <Message>Assert.Equal() Failure: Values differ
Expected: 1</Message>
        </ErrorInfo>
      </Output>
    </UnitTestResult>
    <UnitTestResult executionId="e2" testId="t2" testName="Spiderly.Shared.Tests.ZzRedTests.FailsWith(text: &quot;a&lt;b&quot;)" outcome="Failed" />
    <UnitTestResult executionId="e3" testId="t3" testName="Spiderly.Shared.Tests.ZzRedTests.Passes" outcome="Passed" />
  </Results>
  <TestDefinitions>
    <UnitTest name="Spiderly.Shared.Tests.ZzRedTests.Fails" storage="/repo/spiderly.shared.tests/bin/release/net10.0/spiderly.shared.tests.dll" id="t1">
      <TestMethod codeBase="/repo/Spiderly.Shared.Tests/bin/Release/net10.0/Spiderly.Shared.Tests.dll" className="Spiderly.Shared.Tests.ZzRedTests" name="Fails" />
    </UnitTest>
    <UnitTest name="Spiderly.Shared.Tests.ZzRedTests.FailsWith(text: &quot;a&lt;b&quot;)" storage="/repo/spiderly.shared.tests/bin/release/net10.0/spiderly.shared.tests.dll" id="t2">
      <TestMethod codeBase="/repo/Spiderly.Shared.Tests/bin/Release/net10.0/Spiderly.Shared.Tests.dll" className="Spiderly.Shared.Tests.ZzRedTests" name="FailsWith" />
    </UnitTest>
  </TestDefinitions>
</TestRun>`;

test("a TRX file gives a test item for each failed test, in its test project's folder as the codeBase cases it", () => {
  assert.deepEqual(trxItems(TRX, "/repo"), [
    { kind: "test", file: "Spiderly.Shared.Tests", name: "Spiderly.Shared.Tests.ZzRedTests.Fails", message: "Assert.Equal() Failure: Values differ" },
    { kind: "test", file: "Spiderly.Shared.Tests", name: 'Spiderly.Shared.Tests.ZzRedTests.FailsWith(text: "a<b")' },
  ]);
});

test("the arguments: the options before --, the command after it, and a missing command refused", () => {
  assert.deepEqual(parseArguments(["--turbo", "--trx", "out", "--", "pnpm", "preflight"]), { turbo: true, karma: null, trx: "out", command: ["pnpm", "preflight"] });
  assert.throws(() => parseArguments(["--turbo"]), /usage/);
  assert.throws(() => parseArguments(["--karma", "--"]), /usage/);
});

const temps = [];
after(() => temps.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

/** A new git repo holding `files` (`{ path: text }`). */
function repoOf(files) {
  const dir = mkdtempSync(join(tmpdir(), "failing-items-"));
  temps.push(dir);
  spawnSync("git", ["init", "-q"], { cwd: dir });
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}

test("turbo's lines are read from their package's folder, a root task's from the root", () => {
  const root = repoOf({ "package.json": '{"name":"mono"}', "packages/shared/package.json": '{"name":"@pa/shared"}' });
  const lines = [
    "@pa/shared:typecheck: src/a.ts(1,14): error TS2322: Type 'string' is not assignable to type 'number'.",
    "//:lint:scripts: scripts/b.mjs(2,1): error TS2304: Cannot find name 'x'.",
    "@pa/shared:typecheck: src/a.ts(1,14): error TS2322: Type 'string' is not assignable to type 'number'.",
  ];

  assert.deepEqual(itemsOfRun({ lines, root, cwd: root, turbo: true }).map(({ file, name }) => `${file} ${name}`), ["packages/shared/src/a.ts TS2322", "scripts/b.mjs TS2304"]);
});

/** run.mjs run from `cwd` over a node script that prints `printed` and exits with `code`. */
function runOver(cwd, printed, code, options = []) {
  const script = `process.stdout.write(${JSON.stringify(printed)}); process.exitCode = ${code};`;
  return spawnSync(process.execPath, [RUN, ...options, "--", process.execPath, "-e", script], { cwd, encoding: "utf8" });
}

test("run.mjs passes the output on, prints the items of a red run and exits with the command's code", () => {
  const root = repoOf({ "package.json": '{"name":"mono"}' });
  const printed = "src/a.ts(1,14): error TS2322: Type 'string' is not assignable to type 'number'.\n";

  const red = runOver(root, printed, 3);

  assert.equal(red.status, 3);
  assert.equal(red.stdout, `${printed}${FAILING_ITEM_PREFIX}{"kind":"compiler","file":"src/a.ts","name":"TS2322","line":1,"message":"Type 'string' is not assignable to type 'number'."}\n`);
});

test("run.mjs prints no item for a green run", () => {
  const root = repoOf({ "package.json": '{"name":"mono"}' });
  const printed = "src/a.ts(1,14): error TS2322: a warning-only tool's line\n";

  const green = runOver(root, printed, 0);

  assert.deepEqual({ status: green.status, stdout: green.stdout }, { status: 0, stdout: printed });
});

test("run.mjs reads the TRX files of its --trx folder", () => {
  const root = repoOf({});
  mkdirSync(join(root, "out"));
  writeFileSync(join(root, "out/a.trx"), TRX.replaceAll("/repo/", `${root}/`));

  const red = runOver(root, "", 1, ["--trx", "out"]);

  assert.equal(red.status, 1);
  assert.match(red.stdout, /^::failing-item::\{"kind":"test","file":"Spiderly.Shared.Tests","name":"Spiderly.Shared.Tests.ZzRedTests.Fails"/m);
});
