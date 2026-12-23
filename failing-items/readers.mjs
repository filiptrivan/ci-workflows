// The Failing items that the output of a test or build tool names. run.mjs reads them for a Pre-push
// check whose tool prints no Failing item itself. The form is the PACMS umbrella's
// scripts/check-plan/failing-items.mjs. A line is read for one of these, after its colour codes go:
//   compiler  an MSBuild or tsc error, `file(line,col): error CS0103: …`, or tsc's pretty
//             `file:line:col - error TS2322: …` (as `ng test` prints it): `file` and its code
//   file      an ESLint finding in its stylish form, a file line then `  line:col  error  … rule`:
//             `file` and its rule
//   test      a vitest failure, ` FAIL  |project| file > group > case`; a test file that failed
//             outside any test, ` FAIL  file [ file ]`, is a `file` item named `vitest`
//   file      an actionlint finding, `file:line:col: message [rule]`: `file`, named `actionlint <rule>`
//   test      a Karma failure, `<browser> (<platform>) <suites and case> FAILED`. Karma names no
//             test file, so `file` is the Karma project's folder, which the run must name
//   any       a line already in the form, which a program of the check printed itself
// A .NET test fails in a TRX file, not in the output: trxItems reads it. Each item's file is a path
// from the checked repo's root.

import { isAbsolute, relative, resolve } from "node:path";

import { FAILING_ITEM_PREFIX } from "../ratchet/cli.mjs";

export { FAILING_ITEM_PREFIX };

/** The line that prints `item`. */
export const failingItemLine = (item) => `${FAILING_ITEM_PREFIX}${JSON.stringify(item)}`;

/** The identity of `item`: its kind, file and name. Its line and message do not count. */
export const itemKey = ({ kind, file = "", name }) => `${kind}\t${file}\t${name}`;

// A terminal's control sequences (ECMA-48 CSI): colours, and Karma's cursor moves.
const CONTROL = /\x1b\[[0-9;?]*[A-Za-z]/g;

const MSBUILD_ERROR = /^(?<file>[^\s(][^(]*)\((?<line>\d+),\d+\): error (?<code>[A-Z]+\d+): (?<message>.*?)(?: \[[^\]]*\])?$/;
const PRETTY_TSC_ERROR = /^(?:Error: )?(?<file>\S+):(?<line>\d+):\d+ - error (?<code>TS\d+): (?<message>.*)$/;
const ESLINT_FILE = /^(\/\S+)$/;
const ESLINT_FINDING = /^\s+(?<line>\d+):\d+\s+(?:error|warning)\s+(?<message>.+?)(?:\s{2,}(?<rule>\S+))?$/;
const VITEST_TEST = /^\s*FAIL\s+(?:\|[^|]*\|\s+)?(?<file>\S+) > (?<name>.+)$/;
const VITEST_FILE = /^\s*FAIL\s+(?:\|[^|]*\|\s+)?(?<file>\S+) \[ .* \]$/;
const ACTIONLINT_FINDING = /^(?<file>[^\s:][^:]*):(?<line>\d+):\d+: (?<message>.+) \[(?<rule>[\w-]+)\]$/;
const KARMA_TEST = /^\S.*? \([^)]*\) (?<name>.+) FAILED$/;

/** `file` as a path from `root`, given from the folder `base` or as an absolute path. */
const fromRoot = (root, base, file) => relative(root, isAbsolute(file) ? file : resolve(base, file));

const KINDS = ["test", "pointer", "file", "compiler", "check"];
const isText = (value) => typeof value === "string" && value !== "";

/**
 * Whether `item` is of the form, by the rules of the umbrella's failing-items.mjs `problemOf`. The
 * umbrella's reader judges a check with a broken item line as one that named no item. So run.mjs
 * passes on only the items that reader reads.
 */
const ofTheForm = (item) =>
  typeof item === "object" && item !== null && !Array.isArray(item) && KINDS.includes(item.kind) && isText(item.name) &&
  (item.kind === "check" ? !("file" in item) : isText(item.file)) &&
  (!("line" in item) || (Number.isInteger(item.line) && item.line > 0)) &&
  (!("message" in item) || typeof item.message === "string");

/** An item line's item when it is of the form, else null. */
function printedItem(text) {
  try {
    const item = JSON.parse(text);
    return ofTheForm(item) ? item : null;
  } catch {
    return null;
  }
}

/**
 * A reader of one output's lines: `read(line, base)` gives the items `line` names, `base` the
 * folder its tool ran in (an ESLint file line opens a file for that folder's next lines). `root`
 * is the checked repo's root; `karma`, the Karma project's folder from `root`, or null.
 */
export function outputReader({ root, karma = null }) {
  const eslintFiles = new Map();
  return function read(raw, base) {
    const line = raw.replace(CONTROL, "").replace(/\r$/, "");
    if (line.startsWith(FAILING_ITEM_PREFIX)) {
      const item = printedItem(line.slice(FAILING_ITEM_PREFIX.length));
      return item ? [item] : [];
    }
    const compiler = MSBUILD_ERROR.exec(line) ?? PRETTY_TSC_ERROR.exec(line);
    if (compiler) {
      const { file, line: at, code, message } = compiler.groups;
      return [{ kind: "compiler", file: fromRoot(root, base, file), name: code, line: Number(at), message }];
    }
    const eslintFile = ESLINT_FILE.exec(line);
    if (eslintFile) {
      eslintFiles.set(base, fromRoot(root, base, eslintFile[1]));
      return [];
    }
    if (line.trim() === "") eslintFiles.delete(base);
    const finding = eslintFiles.has(base) && ESLINT_FINDING.exec(line);
    if (finding) {
      const { line: at, message, rule } = finding.groups;
      return [{ kind: "file", file: eslintFiles.get(base), name: rule ?? "eslint", line: Number(at), message }];
    }
    const actionlint = ACTIONLINT_FINDING.exec(line);
    if (actionlint) {
      const { file, line: at, message, rule } = actionlint.groups;
      return [{ kind: "file", file: fromRoot(root, base, file), name: `actionlint ${rule}`, line: Number(at), message }];
    }
    const test = VITEST_TEST.exec(line);
    if (test) return [{ kind: "test", file: fromRoot(root, base, test.groups.file), name: test.groups.name }];
    const testFile = VITEST_FILE.exec(line);
    if (testFile) return [{ kind: "file", file: fromRoot(root, base, testFile.groups.file), name: "vitest", message: "the file failed outside any test" }];
    const karmaTest = karma !== null && KARMA_TEST.exec(line);
    if (karmaTest) return [{ kind: "test", file: karma, name: karmaTest.groups.name }];
    return [];
  };
}

const XML_ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const unescapeXml = (text) => text.replace(/&(amp|lt|gt|quot|apos);/g, (_, name) => XML_ENTITIES[name]);
const attribute = (tag, name) => {
  const match = new RegExp(`\\s${name}="([^"]*)"`).exec(tag);
  return match ? unescapeXml(match[1]) : null;
};

/**
 * The failed tests of the TRX file `xml` (`dotnet test --logger trx`), each a test item: `name`,
 * the test's name; `file`, its test project's folder from `root`, since a TRX names no test file.
 * The folder comes from the test method's codeBase, the assembly's path, cut before its `/bin/`;
 * the UnitTest's `storage` holds the same path in lower case.
 */
export function trxItems(xml, root) {
  const folders = new Map();
  for (const [unitTest] of xml.matchAll(/<UnitTest\s[\s\S]*?<\/UnitTest>/g)) {
    const codeBase = attribute(/<TestMethod\s[^>]*>/.exec(unitTest)?.[0] ?? "", "codeBase");
    if (codeBase) folders.set(attribute(unitTest, "id"), codeBase.replace(/[\\/]bin[\\/][\s\S]*$/, ""));
  }
  const items = [];
  for (const [result] of xml.matchAll(/<UnitTestResult\s[^>]*?(?:\/>|>[\s\S]*?<\/UnitTestResult>)/g)) {
    const tag = /<UnitTestResult\s[^>]*>/.exec(result)[0];
    if (attribute(tag, "outcome") !== "Failed") continue;
    const folder = folders.get(attribute(tag, "testId"));
    const message = /<Message>([^<\n]*)/.exec(result)?.[1];
    items.push({
      kind: "test",
      file: folder ? relative(root, folder) || "." : ".",
      name: attribute(tag, "testName"),
      ...(message && { message: unescapeXml(message) }),
    });
  }
  return items;
}
