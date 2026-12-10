// Pins the tree mode of a Repo (repo.mjs `Repo.at`): a repo read at a commit of its clone, with no
// checkout, answers every pointer as a checkout of that commit does (pacms-workspace#4656).
//
//   node --test pointer-check/tree.test.mjs

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { dropIgnored } from "./check.mjs";
import { gitignoreMatcher } from "./gitignore.mjs";
import { git, repo, writeTree } from "./pointer-check.fixtures.mjs";
import { pointersIn } from "./pointers.mjs";
import { Repo } from "./repo.mjs";
import { SiblingTreeError } from "./sibling-tree.mjs";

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

// A repo with two commits, and the first one's hash.
function twoCommits(parent = mkdtempSync(join(tmpdir(), "pointer-check-"))) {
  const dir = repo(FIRST, parent);
  git(dir, "commit", "-qm", "first");
  const first = git(dir, "rev-parse", "HEAD");
  writeTree(dir, SECOND);
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "second");
  return { dir, first, parent };
}

// A checkout of `commit` of the clone at `dir`, in its own directory.
function checkoutOf(dir, commit) {
  const into = join(mkdtempSync(join(tmpdir(), "pointer-check-checkout-")), "repo");
  git(dir, "worktree", "add", "-q", "--detach", into, commit);
  return into;
}

const PROSE = [
  "Orders are placed in `src/order.ts` by `placeOrder()`, see `Order.total` and `Payment.Amount`.",
  "The guide is `docs/guide.md` → \"Placing an order\", per ADR 0007.",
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
  const scratch = mkdtempSync(join(tmpdir(), "pointer-check-tmp-"));
  const logged = gitLogged(scratch);
  const saved = { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR };
  process.env.PATH = `${logged.bin}:${process.env.PATH}`;
  process.env.TMPDIR = scratch;
  let tree;
  try {
    tree = Repo.at(dir, first);
    assert.equal(tree.resolvePath("src/order.ts"), 1);
    assert.equal(tree.resolveAdr("0007", ""), 1);
    assert.deepEqual(logged.contentReads(), ["cat-file blob"], "only the config is read before a check needs contents");

    assert.ok(tree.headingTargets("docs/guide.md").length > 0);
    assert.equal(tree.resolveSymbol("Payment.Amount"), 1);
    assert.equal(answers(tree).flat().length > 0, true);
    assert.deepEqual(logged.contentReads(), ["cat-file blob", "cat-file --batch"], "one batch process for every read");
    assert.deepEqual(readdirSync(scratch).filter((name) => name !== "bin"), [], "no scratch directory");
  } finally {
    tree?.close();
    Object.assign(process.env, saved);
    if (saved.TMPDIR === undefined) delete process.env.TMPDIR;
  }
});

test("a tree-mode Repo's sibling is a tree-mode Repo at the ref its caller gave, and a pointer behind its name resolves there", () => {
  const parent = mkdtempSync(join(tmpdir(), "pointer-check-"));
  const umbrella = repo({ "GLOSSARY.md": "# Glossary\n", "src/Order.cs": "public class Order { public int Total; }\n" }, parent, "umbrella");
  git(umbrella, "commit", "-qm", "origin's tip");
  const tip = git(umbrella, "rev-parse", "HEAD");
  writeTree(umbrella, { "LATER.md": "# Later\n", "src/Order.cs": "public class Order { public int Total; public int Weight; }\n" });
  git(umbrella, "commit", "-qam", "later");
  git(umbrella, "add", "-A");
  git(umbrella, "commit", "-qm", "later file");
  const { dir, first } = twoCommits(parent);
  const tree = Repo.at(dir, first, { siblings: new Map([["umbrella", { clone: umbrella, ref: tip }]]) });
  try {
    const sibling = tree.sibling("umbrella");
    assert.ok(sibling instanceof Repo && sibling.tree, "a tree-mode Repo");
    assert.equal(sibling.tree.tree, git(umbrella, "rev-parse", `${tip}^{tree}`));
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

test("a symlinked directory's file resolves in tree mode as in a checkout, and is not scanned twice", () => {
  const dir = repo({ ".agents/skills/grill/SKILL.md": "# Grill\n\n## Steps\n" });
  mkdirSync(join(dir, ".claude/skills"), { recursive: true });
  symlinkSync("../../.agents/skills/grill", join(dir, ".claude/skills/grill"));
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "link");
  const tree = Repo.at(dir, "HEAD");
  const checkout = new Repo(dir);
  try {
    assert.equal(tree.resolvePath(".claude/skills/grill/SKILL.md"), 1);
    assert.deepEqual(tree.files.sort(), checkout.files.sort());
    assert.deepEqual(tree.scanned, checkout.scanned);
    assert.deepEqual(tree.headingTargets(".claude/skills/grill/SKILL.md"), checkout.headingTargets(".claude/skills/grill/SKILL.md"));
    assert.equal(tree.isSymlink(".claude/skills/grill"), true);
  } finally {
    tree.close();
  }
});

test("dropIgnored drops a pointer to a path a tree-mode Repo's own .gitignore files match", () => {
  const dir = repo({
    ".gitignore": "*.local.json\n.secrets/\n",
    "apps/web/.gitignore": "/out/\n!keep.local.json\n",
    "docs/live.md": "x\n",
  });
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
  const dir = repo(rules);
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
  const matches = gitignoreMatcher(Object.entries(rules).map(([path, text]) => ({ dir: path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "", text })));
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
  assert.throws(() => tree.sibling("umbrella"), SiblingTreeError);
});

// A `git` on PATH that logs each call to the real git, so a test counts what a Repo runs.
function gitLogged(scratch) {
  const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  const bin = join(scratch, "bin");
  const log = join(bin, "calls.log");
  mkdirSync(bin);
  writeFileSync(log, "");
  writeFileSync(join(bin, "git"), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\nexec '${real}' "$@"\n`);
  chmodSync(join(bin, "git"), 0o755);
  return {
    bin,
    // Each call that reads a file's contents, as `cat-file <option>`.
    contentReads: () =>
      readFileSync(log, "utf8")
        .split("\n")
        .filter((line) => line.startsWith("cat-file") || line.startsWith("show"))
        .map((line) => line.split(" ").slice(0, 2).join(" ")),
  };
}
