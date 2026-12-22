// Pins the tree mode of a Repo (repo.mjs `Repo.at`): a repo read at a commit of its clone, with no
// checkout, answers every pointer as a checkout of that commit does (pacms-workspace#4656).
//
//   node --test pointer-check/tree.test.mjs

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { dropIgnored, failureMessage, resolvedPointers } from "./check.mjs";
import { gitignoreMatcher } from "./gitignore.mjs";
import { git, repo, writeTree } from "./pointer-check.fixtures.mjs";
import { pointersIn } from "./pointers.mjs";
import { declarationsIn } from "./names.mjs";
import { Repo } from "./repo.mjs";
import { proseOf } from "./scan.mjs";
import { SiblingTreeError } from "./sibling-tree.mjs";
import { MissingRefError } from "./tree.mjs";

// Each directory a test makes, removed once the file's tests end.
const made = [];
after(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});
function scratchDir(prefix = "pointer-check-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  made.push(dir);
  return dir;
}

const FIRST = {
  ".pointer-check.jsonc": JSON.stringify({ siblings: { umbrella: ["../umbrella"] } }),
  "package.json": JSON.stringify({ name: "@shop/shared", exports: { "./*": "./src/*" } }),
  "src/order.ts": "export class Order { total = 0; }\nexport function placeOrder() {}\n",
  "src/Payment.cs": "public class Payment { public int Amount; }\n",
  "docs/guide.md": "# Guide\n\n## Placing an order\n\nText.\n",
  "docs/adr/0007-orders-are-event-sourced.md": "# 0007. Orders are event sourced\n",
};
const SECOND = {
  "src/refund.ts": "export class Refund { amount = 0; }\n",
  "docs/adr/0008-refunds-go-back-to-the-card.md": "# 0008. Refunds go back to the card\n",
};

// A repo with two commits, and the first one's hash. The first commit holds a symlinked directory.
function twoCommits(parent = scratchDir()) {
  const dir = repo(FIRST, parent);
  symlinkSync("../docs", join(dir, "src/docs"));
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "first");
  const first = git(dir, "rev-parse", "HEAD");
  writeTree(dir, SECOND);
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "second");
  return { dir, first, parent };
}

// A checkout of `commit` of the clone at `dir`, in its own directory.
function checkoutOf(dir, commit) {
  const into = join(scratchDir("pointer-check-checkout-"), "repo");
  git(dir, "worktree", "add", "-q", "--detach", into, commit);
  return into;
}

const PROSE = [
  "Orders are placed in `src/order.ts` by `placeOrder()`, see `Order.total` and `Payment.Amount`.",
  "The guide is `docs/guide.md` → \"Placing an order\", per ADR 0007, also at `src/docs/guide.md`.",
  "Refunds: `src/refund.ts`, `Refund.amount`, ADR 0008, `docs/guide.md` → \"Refunding\".",
  "The package path `@shop/shared/order.ts` and `@shop/shared/refund.ts`.",
];

// What each pointer in PROSE resolves to in `repo`.
function answers(repo) {
  return PROSE.map((text) => pointersIn(text, { repo, file: "docs/live.md", kind: "markdown" }).map((pointer) => [pointer.display, pointer.resolve()]));
}

test("a tree-mode Repo at the first commit resolves every pointer as a checkout of that commit does", () => {
  const { dir, first } = twoCommits();
  const tree = Repo.at(dir, first);
  const checkout = new Repo(checkoutOf(dir, first));
  try {
    assert.deepEqual(answers(tree), answers(checkout));
    assert.equal(tree.resolvePath("src/order.ts"), 1);
    assert.deepEqual(tree.headingTargets("docs/guide.md"), checkout.headingTargets("docs/guide.md"));
    assert.equal(tree.resolveSymbol("Payment.Amount"), 1);
    assert.equal(tree.resolveAdr("0007", ""), 1);
    assert.equal(tree.resolvePath("src/refund.ts"), 0, "a file only the second commit holds");
    assert.equal(tree.resolveSymbol("Refund"), 0);
    assert.equal(tree.resolveAdr("0008", ""), 0);
    assert.equal(new Repo(dir).resolvePath("src/refund.ts"), 1, "the second commit's checkout holds it");
  } finally {
    tree.close();
  }
});

test("a tree-mode Repo writes no scratch directory, reads no contents but its config until a check needs them, and starts one batch process", () => {
  const { dir, first } = twoCommits();
  const scratch = scratchDir("pointer-check-tmp-");
  const logged = gitLogged(scratch);
  const saved = { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR };
  process.env.PATH = `${logged.bin}:${process.env.PATH}`;
  process.env.TMPDIR = scratch;
  let tree;
  try {
    tree = Repo.at(dir, first);
    assert.equal(tree.resolvePath("src/order.ts"), 1);
    assert.equal(tree.resolvePath("src/docs/guide.md"), 1);
    assert.equal(tree.resolveAdr("0007", ""), 1);
    assert.deepEqual(logged.contentReads(), ["show"], "one call reads the config and the link targets, before a check needs contents");

    assert.ok(tree.headingTargets("docs/guide.md").length > 0);
    assert.equal(tree.resolveSymbol("Payment.Amount"), 1);
    assert.ok(answers(tree).flat().length > 0);
    assert.deepEqual(logged.contentReads(), ["show", "cat-file --batch"], "one batch process for every read");
    assert.deepEqual(readdirSync(scratch).filter((name) => name !== "bin"), [], "no scratch directory");
  } finally {
    tree?.close();
    Object.assign(process.env, saved);
    if (saved.TMPDIR === undefined) delete process.env.TMPDIR;
  }
});

test("a tree-mode Repo's sibling is a tree-mode Repo at the ref its caller gave, and a pointer behind its name resolves there", () => {
  const parent = scratchDir();
  const umbrella = repo({ "GLOSSARY.md": "# Glossary\n", "src/Order.cs": "public class Order { public int Total; }\n" }, parent, "umbrella");
  git(umbrella, "commit", "-qm", "origin's tip");
  const tip = git(umbrella, "rev-parse", "HEAD");
  writeTree(umbrella, { "LATER.md": "# Later\n", "src/Order.cs": "public class Order { public int Total; public int Weight; }\n" });
  git(umbrella, "add", "-A");
  git(umbrella, "commit", "-qm", "later");
  const { dir, first } = twoCommits(parent);
  const tree = Repo.at(dir, first, { siblings: new Map([["umbrella", { clone: umbrella, ref: tip }]]) });
  try {
    assert.ok(tree.sibling("umbrella") instanceof Repo);
    // The sibling's checkout holds LATER.md and Order.Weight, so only a Repo at the given ref lacks them.
    const text = "Umbrella `GLOSSARY.md` and umbrella `LATER.md`, umbrella `Order.Total` and umbrella `Order.Weight`.";
    assert.deepEqual(
      pointersIn(text, { repo: tree, file: "docs/live.md", kind: "markdown" }).map((pointer) => [pointer.display, pointer.resolve()]),
      [
        ["umbrella GLOSSARY.md", 1],
        ["umbrella LATER.md", 0],
        ["umbrella Order.Total", 1],
        ["umbrella Order.Weight", 0],
      ],
    );
    assert.equal(Repo.at(dir, first).sibling("umbrella"), null, "a sibling its caller names no ref for is absent");
  } finally {
    tree.close();
  }
});

test("a symlinked directory's file resolves in tree mode as in a checkout", () => {
  const dir = repo({ ".agents/skills/grill/SKILL.md": "# Grill\n\n## Steps\n" }, scratchDir());
  mkdirSync(join(dir, ".claude/skills"), { recursive: true });
  symlinkSync("../../.agents/skills/grill", join(dir, ".claude/skills/grill"));
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "link");
  const tree = Repo.at(dir, "HEAD");
  const checkout = new Repo(dir);
  const linked = ".claude/skills/grill/SKILL.md";
  try {
    assert.equal(tree.resolvePath(linked), 1);
    assert.equal(checkout.resolvePath(linked), 1);
    assert.deepEqual(tree.headingTargets(linked), checkout.headingTargets(linked));
  } finally {
    tree.close();
  }
});

test("dropIgnored drops a pointer to a path a tree-mode Repo's own .gitignore files match", () => {
  const dir = repo(
    {
      ".gitignore": "*.local.json\n.secrets/\n",
      "apps/web/.gitignore": "/out/\n!keep.local.json\n",
      "docs/live.md": "x\n",
    },
    scratchDir(),
  );
  git(dir, "commit", "-qm", "rules");
  // The working tree's rules differ from the commit's: the tree's own count.
  writeFileSync(join(dir, ".gitignore"), "CLAUDE.local.md\n");
  const tree = Repo.at(dir, "HEAD");
  const failing = (path) => ({ file: "docs/live.md", line: 1, column: 1, ignorable: { owner: tree, path } });
  const failures = ["config/app.local.json", ".secrets/token", "apps/web/out/page.html", "apps/web/keep.local.json", "CLAUDE.local.md", "config/app.json"].map(failing);
  try {
    dropIgnored(failures);
    assert.deepEqual(
      failures.map((failure) => failure.ignorable.path),
      ["apps/web/keep.local.json", "CLAUDE.local.md", "config/app.json"],
    );
  } finally {
    tree.close();
  }
});

test("the tree's ignore rules match a path as git check-ignore does", () => {
  const rules = {
    ".gitignore": "# comment\n*.local.json\n/backups/\nbuild/\n**/node_modules/\ndocs/**/draft-*.md\nlogs/**\n[Tt]emp?.txt\n\\#hash\n!important.local.json\n",
    "apps/web/.gitignore": "/out/\ncache\n!keep.log\n*.log\n",
  };
  const dir = repo(rules, scratchDir());
  const paths = [
    "a.local.json", "deep/x/a.local.json", "important.local.json", "backups/", "x/backups/", "build/", "src/build/", "build",
    "node_modules/", "apps/node_modules/", "docs/draft-a.md", "docs/a/b/draft-a.md", "docs/final.md", "logs/a/b.txt", "logs/", "logs", "x/logs/",
    "Temp1.txt", "temp1.txt", "Temp12.txt", "#hash", "apps/web/out/", "out/", "apps/web/cache", "apps/web/x/cache",
    "apps/web/keep.log", "apps/web/a.log", "a.log",
  ];
  const ignored = new Set(
    execFileSync("git", ["check-ignore", "--no-index", "--stdin", "-z"], { cwd: dir, input: `${paths.join("\0")}\0`, encoding: "utf8" })
      .split("\0")
      .filter(Boolean),
  );
  const matches = gitignoreMatcher(Object.entries(rules).map(([path, text]) => ({ path, text })));
  assert.deepEqual(
    paths.filter((path) => matches(path)),
    paths.filter((path) => ignored.has(path)),
  );
});

test("a commit the clone does not hold throws a SiblingTreeError, for the repo and for a sibling", () => {
  const { dir, first, parent } = twoCommits();
  const missing = "0".repeat(40);
  assert.throws(() => Repo.at(dir, missing), SiblingTreeError);
  const umbrella = repo({ "GLOSSARY.md": "# Glossary\n" }, parent, "umbrella");
  git(umbrella, "commit", "-qm", "tip");
  const tree = Repo.at(dir, first, { siblings: new Map([["umbrella", { clone: umbrella, ref: missing }]]) });
  try {
    assert.throws(() => tree.sibling("umbrella"), SiblingTreeError);
  } finally {
    tree.close();
  }
});

test("a label opens the message of each error a Tree throws, a commit it lacks and a blob it lacks", () => {
  const { dir, first } = twoCommits();
  const label = "--sibling-tree repo=x";
  assert.throws(() => Repo.at(dir, "0".repeat(40), { label }), (error) => error instanceof MissingRefError && error.message.startsWith(`${label}: `));
  const blob = git(dir, "rev-parse", `${first}:src/Payment.cs`);
  rmSync(join(dir, ".git", "objects", blob.slice(0, 2), blob.slice(2)));
  const tree = Repo.at(dir, first, { label });
  try {
    assert.throws(() => tree.read("src/Payment.cs"), (error) => error instanceof SiblingTreeError && error.message.startsWith(`${label}: git could not read`));
  } finally {
    tree.close();
  }
});

// A `git` on PATH that runs the shell line `line` and then the real git, so a test sees or stops
// what a Repo runs. `$@` holds git's arguments.
function gitWrapped(scratch, line) {
  const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  const bin = join(scratch, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "git"), `#!/bin/sh\n${line}\nexec '${real}' "$@"\n`);
  chmodSync(join(bin, "git"), 0o755);
  return bin;
}

// A `git` on PATH that logs each call to the real git, so a test counts what a Repo runs.
function gitLogged(scratch) {
  const log = join(scratch, "bin", "calls.log");
  const bin = gitWrapped(scratch, `printf '%s\\n' "$*" >> '${log}'`);
  writeFileSync(log, "");
  return {
    bin,
    // Each call that reads a file's contents: `show`, or `cat-file` with its option.
    contentReads: () =>
      readFileSync(log, "utf8")
        .split("\n")
        .filter((line) => line.startsWith("cat-file") || line.startsWith("show"))
        .map((line) => line.split(" ").slice(0, line.startsWith("show") ? 1 : 2).join(" ")),
  };
}

// A `git` on PATH that hangs on the subcommand `hung` and runs the real git for any other.
const gitHanging = (scratch, hung) => gitWrapped(scratch, `[ "$1" = '${hung}' ] && exec sleep 30`);

// The time limit a test gives: far above a real git's few ms, far below the hung git's 30 s.
const LIMIT_MS = 1000;

// `act` with a git on PATH that hangs on `hung`: it throws an error whose code is ETIMEDOUT, at the limit.
function throwsAtLimit(hung, act) {
  const saved = process.env.PATH;
  process.env.PATH = `${gitHanging(scratchDir("pointer-check-hung-"), hung)}:${saved}`;
  const started = Date.now();
  try {
    assert.throws(act, { code: "ETIMEDOUT" });
  } finally {
    process.env.PATH = saved;
  }
  assert.ok(Date.now() - started < 10_000, "the call ends at its limit, not when git ends");
}

for (const [hung, read] of [
  ["rev-parse", (dir, first) => Repo.at(dir, first, { timeout: LIMIT_MS })],
  ["ls-tree", (dir, first) => Repo.at(dir, first, { timeout: LIMIT_MS })],
  // The config's read at construction.
  ["show", (dir, first) => Repo.at(dir, first, { timeout: LIMIT_MS })],
  ["cat-file", (dir, first) => Repo.at(dir, first, { timeout: LIMIT_MS }).read("src/order.ts")],
]) {
  test(`a git ${hung} past the caller's time limit throws an error whose code is ETIMEDOUT`, () => {
    const { dir, first } = twoCommits();
    throwsAtLimit(hung, () => read(dir, first));
  });
}

test("a tree-mode Repo's sibling gets the time limit its caller gave", () => {
  const { dir, first, parent } = twoCommits();
  const umbrella = repo({ "GLOSSARY.md": "# Glossary\n" }, parent, "umbrella");
  git(umbrella, "commit", "-qm", "tip");
  const tree = Repo.at(dir, first, { siblings: new Map([["umbrella", { clone: umbrella, ref: "HEAD" }]]), timeout: LIMIT_MS });
  try {
    throwsAtLimit("rev-parse", () => tree.sibling("umbrella"));
  } finally {
    tree.close();
  }
});

test("resolvedPointers reads a text that is no file of the repo, as proseOf reads it, and skips a fenced block", () => {
  const { dir } = twoCommits();
  const tree = Repo.at(dir, "HEAD");
  const body = ["It reads `src/order.ts` and `src/gone.ts`.", "", "```sh", "cat src/fenced.ts `src/fenced.ts`", "```", "See ADR 0007."].join("\n");
  try {
    const resolved = resolvedPointers(tree, "ISSUE.md", proseOf("ISSUE.md", body));
    assert.deepEqual(
      resolved.map(({ line, pointer, targets }) => [line, pointer.display, targets]),
      [
        [1, "src/order.ts", 1],
        [1, "src/gone.ts", 0],
        [6, "ADR 0007", 1],
      ],
    );
    assert.match(failureMessage(resolved[1].pointer, 0), /`src\/gone.ts`/);
  } finally {
    tree.close();
  }
});

test("declarationsIn gives each declaration of a file's code with its line and indent, and none from a comment or string", () => {
  const text = ["// function inComment() {}", "export function placeOrder() {", '  const label = "const inString = 1";', "  let total = 0;", "}", "export const LIMIT = 5;"].join("\n");

  assert.deepEqual(declarationsIn("src/order.ts", text), [
    { name: "placeOrder", line: 2, indent: 0 },
    { name: "label", line: 3, indent: 2 },
    { name: "total", line: 4, indent: 2 },
    { name: "LIMIT", line: 6, indent: 0 },
  ]);
  assert.deepEqual(declarationsIn("docs/guide.md", text), []);
});
