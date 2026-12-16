// Pins the Retired-pattern check at its CLI, as the push lane (`--base <ref>`) and CI (no option) run
// it: each test builds a real git repo in a temp folder, so the change and its merge-base are two real
// git trees, runs the real pinned ast-grep (installed on first use), and asserts only the exit code and the printed text. It is
// an exact rule of the Ratchet module (ratchet/ratchet.mjs), so the merge-base holds the known uses.
//
//   node --test retired-patterns/retired-patterns.test.mjs

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { FAILING_ITEM_PREFIX } from "../ratchet/cli.mjs";
import { breaksOn, HELPER_VERDICT_PREFIX, INSTALL, RULES_FILE } from "./retired-patterns.mjs";

const CLI = join(dirname(fileURLToPath(import.meta.url)), "retired-patterns.mjs");

const git = (dir, ...args) =>
  execFileSync("git", ["-c", "user.name=Check", "-c", "user.email=check@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: dir, encoding: "utf8" }).trim();

/** Writes `files` into `dir` and stages them; a null content deletes its file. */
function stage(dir, files) {
  for (const [path, content] of Object.entries(files)) {
    if (content === null) rmSync(join(dir, path));
    else {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), content);
    }
  }
  git(dir, "add", "-A");
}

const commit = (dir) => git(dir, "commit", "-q", "--no-verify", "-m", "a commit");

const TARGET = "pa-storefront Target architecture: a page reads the store through the store client, never with fetch.";

/** A rule that retires a bare `fetch(...)` call in JavaScript, in `state`. */
const fetchRule = (state) => ({ id: "no-bare-fetch", language: "JavaScript", rule: { pattern: "fetch($$$ARGS)" }, message: "Call the store client, not fetch.", target: TARGET, state });

const rulesFile = (...rules) => `${JSON.stringify({ rules }, null, 2)}\n`;

/** A real git repo whose HEAD holds `head` and the rules `rules`, and whose index holds `staged` on top of it. */
function repo(t, rules, head, staged = {}) {
  const dir = mkdtempSync(join(tmpdir(), "retired-patterns-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  git(dir, "init", "-q", "-b", "main");
  stage(dir, { "README.md": "a repo\n", [RULES_FILE]: rulesFile(...rules), ...head });
  commit(dir);
  stage(dir, staged);
  return dir;
}

function run(dir, args, env = {}) {
  const { status, stdout, stderr } = spawnSync(process.execPath, [CLI, ...args], { cwd: dir, encoding: "utf8", env: { ...process.env, ...env } });
  return { status, output: stdout + stderr };
}

/** The push lane's call and CI's call on what `dir` stages, once committed. */
function pushCalls(dir) {
  const base = git(dir, "rev-parse", "HEAD");
  commit(dir);
  return [run(dir, ["--base", base]), run(dir, [])];
}

const OLD = { "src/page.js": "export async function page() {\n  return fetch('/api/old');\n}\n" };

test("an earned rule refuses a change that adds a new use, and prints its Target architecture line and its Failing item", (t) => {
  const dir = repo(t, [fetchRule("refuses")], OLD, { "src/cart.js": "export const cart = () => fetch('/api/cart');\n" });
  const item = { kind: "file", file: "src/cart.js", name: "retired patterns", message: "no-bare-fetch `fetch('/api/cart')`: a use at line 1" };
  for (const { status, output } of pushCalls(dir)) {
    assert.equal(status, 1, output);
    assert.equal(
      output,
      "retired patterns: src/cart.js: no-bare-fetch `fetch('/api/cart')` is a use at line 1; on the merge-base: no such use.\n\n" +
        `Call the store client, not fetch.\nTarget architecture: ${TARGET}\n\n` +
        `retired patterns: 1 refusal\n${FAILING_ITEM_PREFIX}${JSON.stringify(item)}\n`,
    );
  }
});

test("a record-only rule records a new use as a Helper verdict and passes", (t) => {
  const dir = repo(t, [fetchRule("record-only")], OLD, { "src/cart.js": "export const cart = () => fetch('/api/cart');\n" });
  const id = "src/cart.js: no-bare-fetch `fetch('/api/cart')`";
  for (const { status, output } of pushCalls(dir)) {
    assert.equal(status, 0, output);
    assert.match(output, /^retired patterns: src\/cart\.js: no-bare-fetch `fetch\('\/api\/cart'\)` is a use at line 1; on the merge-base: no such use\. Admitted: the rule no-bare-fetch is record-only/m);
    assert.ok(output.includes(`${HELPER_VERDICT_PREFIX}${JSON.stringify({ helper: "no-bare-fetch", case: id, verdict: "hit" })}\n`), output);
    assert.match(output, /, 1 use recorded$/m);
    assert.ok(!output.includes(FAILING_ITEM_PREFIX), output);
  }
});

test("a change that keeps an old use passes, also when the lines around it move and the file changes", (t) => {
  const moved = { "src/page.js": "// a comment above\nexport async function page() {\n  const at = '/x';\n  return fetch('/api/old');\n}\n" };
  for (const { status, output } of pushCalls(repo(t, [fetchRule("refuses")], OLD, moved))) {
    assert.equal(status, 0, output);
    assert.match(output, /^retired patterns: no new use of a refusing rule against the merge-base [0-9a-f]{12}, 1 rule$/m);
  }
});

test("a second use of the same text in a file is new", (t) => {
  const twice = { "src/page.js": `${OLD["src/page.js"]}export const again = () => fetch('/api/old');\n` };
  for (const { status, output } of pushCalls(repo(t, [fetchRule("refuses")], OLD, twice))) {
    assert.equal(status, 1, output);
    assert.match(output, /^retired patterns: src\/page\.js: no-bare-fetch `fetch\('\/api\/old'\)` \(2\) is a use at line 4;/m);
  }
});

test("a rule the change adds counts each use the merge-base has as known", (t) => {
  const dir = repo(t, [], OLD, { [RULES_FILE]: rulesFile(fetchRule("refuses")), "src/page.js": `// touched\n${OLD["src/page.js"]}` });
  for (const { status, output } of pushCalls(dir)) assert.equal(status, 0, output);
});

test("a change never frees its own new use: moving its rule back to record-only, or deleting the rule, is still refused", (t) => {
  const added = { "src/cart.js": "export const cart = () => fetch('/api/cart');\n" };
  for (const rules of [rulesFile(fetchRule("record-only")), rulesFile()]) {
    for (const { status, output } of pushCalls(repo(t, [fetchRule("refuses")], OLD, { [RULES_FILE]: rules, ...added }))) {
      assert.equal(status, 1, output);
      assert.match(output, /^retired patterns: src\/cart\.js: no-bare-fetch `fetch\('\/api\/cart'\)` is a use at line 1;/m);
    }
  }
});

test("with ast-grep absent, the check exits 2 and prints the install command", (t) => {
  const dir = repo(t, [fetchRule("refuses")], OLD, { "src/cart.js": "fetch('/x');\n" });
  const base = git(dir, "rev-parse", "HEAD");
  commit(dir);
  const { status, output } = run(dir, ["--base", base], { RETIRED_PATTERNS_AST_GREP: join(dir, "no-ast-grep") });
  assert.equal(status, 2);
  assert.ok(output.startsWith("retired patterns: ast-grep is not installed at "), output);
  assert.ok(output.includes(`run ${INSTALL}`), output);
});

test("a rule that names no Target architecture line stops the check with exit 2", (t) => {
  const { target, ...noTarget } = fetchRule("refuses");
  const dir = repo(t, [noTarget], OLD, { "src/a.js": "a\n" });
  const [{ status, output }] = pushCalls(dir);
  assert.equal(status, 2);
  assert.match(output, /rule 1 \(no-bare-fetch\) names no Target architecture line/);
});

test("ratchet report reads each use of a tree, and a tree with no rules file has none", (t) => {
  const dir = repo(t, [fetchRule("record-only")], OLD);
  const head = git(dir, "rev-parse", "HEAD");
  const [use] = breaksOn({ ref: head, name: head.slice(0, 12), cwd: dir });
  assert.deepEqual(use, {
    id: "src/page.js: no-bare-fetch `fetch('/api/old')`",
    value: "a use at line 2",
    fix: `Call the store client, not fetch.\nTarget architecture: ${TARGET}`,
    paths: ["src/page.js"],
    bytes: 0,
  });
  stage(dir, { [RULES_FILE]: null });
  commit(dir);
  const bare = git(dir, "rev-parse", "HEAD");
  assert.deepEqual(breaksOn({ ref: bare, name: bare.slice(0, 12), cwd: dir }), []);
});
