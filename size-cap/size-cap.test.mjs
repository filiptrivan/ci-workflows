// Pins the Size cap at its CLI, run as a pre-commit hook (`--staged`) and CI (`--base <ref>`, or no
// option) run it: each test builds a real git repo in a temp folder, so the change and its merge-base
// are two real git trees, and asserts only the exit code and the printed text. Its builders:
// size-cap.fixtures.mjs. A test imports each text that the Size cap's files export, and copies none.
//
//   node --test size-cap/size-cap.test.mjs

import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { BAD_MARK, EXEMPTION_FIX, WIDENED_FIX } from "./marks.mjs";
import { commit, git, repo, run, sizeLines, stage, text } from "./size-cap.fixtures.mjs";
import { breaksOn, SETTINGS_SHAPE } from "./size-cap.mjs";
import { FOOTER, RECIPES, SPLIT } from "./size-refusal.mjs";

/** Runs the check on what `dir` stages, then commits it and runs CI's call against HEAD's old tip. */
function bothCalls(dir) {
  const staged = run(dir, "--staged");
  const base = commit(dir);
  return [staged, run(dir, "--base", base), run(dir)];
}

/* ---------------------------------------------------------------- a break the change brings */

test("each refusal prints a Failing item: the file, the rule size cap and what breaks it; a pass prints none", () => {
  const dir = repo({}, { "src/orders.ts": text(25_000), "src/stock.ts": text(100) });

  for (const refused of bothCalls(dir)) {
    assert.deepEqual(refused.items, [{ kind: "file", file: "src/orders.ts", name: "size cap", message: "25,000 bytes = 6,250 tokens (bytes/4)" }]);
  }
  const passed = run(repo({}, { "src/stock.ts": text(100) }), "--staged");
  assert.deepEqual([passed.status, passed.items], [0, []]);
});

test("a new file over the cap is refused with its size, its merge-base value, the code recipe and the footer", () => {
  const dir = repo({}, { "src/orders.ts": text(25_000) });

  for (const refused of bothCalls(dir)) {
    assert.equal(refused.status, 1);
    assert.equal(
      refused.out,
      "size cap: src/orders.ts is 25,000 bytes = 6,250 tokens (bytes/4); on the merge-base: no such file.\n\n" +
        `The cap is 5,000 tokens (20,000 bytes).\n\n${SPLIT}\n\n${RECIPES.code}\n\n${FOOTER}\n\nsize cap: 1 refusal\n`,
    );
  }
});

test("a file that crosses the cap is refused with its size and its merge-base size; one at exactly 20,000 bytes passes", () => {
  const dir = repo({ "src/orders.ts": text(19_000), "src/stock.ts": text(19_000) }, { "src/orders.ts": text(20_001), "src/stock.ts": text(20_000) });

  for (const refused of bothCalls(dir)) {
    assert.equal(refused.status, 1);
    assert.match(refused.out, /^size cap: src\/orders\.ts is 20,001 bytes = 5,001 tokens \(bytes\/4\); on the merge-base: 19,000 bytes\.$/m);
    assert.doesNotMatch(refused.out, /src\/stock\.ts/);
  }
});

test("a file over the cap on both trees passes when it grows, and a file under the cap on both passes", () => {
  const dir = repo({ "src/big.ts": text(40_000), "src/small.ts": text(1_000) }, { "src/big.ts": text(45_000), "src/small.ts": text(2_000) });

  for (const passed of bothCalls(dir)) {
    assert.equal(passed.status, 0, passed.out);
    assert.match(passed.out, /^size cap: no new break against the merge-base [0-9a-f]{12} \(3 files judged\)$/m);
  }
});

test("a fixed file that goes back over the cap is refused, because the merge-base has it under the cap", () => {
  const dir = repo({ "src/big.ts": text(40_000) }, { "src/big.ts": text(3_000) });
  commit(dir);
  stage(dir, { "src/big.ts": text(40_000) });

  for (const refused of bothCalls(dir)) {
    assert.equal(refused.status, 1);
    assert.deepEqual(sizeLines(refused.out), ["size cap: src/big.ts is over"]);
    assert.match(refused.out, /; on the merge-base: 3,000 bytes\.$/m);
  }
});

test("a file split away is no break, and a file renamed over the cap is a new path, so it is refused", () => {
  const dir = repo({ "src/a.ts": text(40_000), "src/b.ts": text(40_000) }, { "src/a.ts": null, "src/a/orders.ts": text(10_000), "src/b.ts": null, "src/c.ts": text(40_000) });

  for (const refused of bothCalls(dir)) assert.deepEqual(sizeLines(refused.out), ["size cap: src/c.ts is over"]);
});

test("CI's call compares HEAD with its merge-base with --base, so a break the base branch brought later is not the change's", () => {
  const dir = repo({ "src/orders.ts": text(1_000) });
  const start = git(dir, "rev-parse", "HEAD");
  git(dir, "checkout", "-q", "-b", "origin-main");
  stage(dir, { "src/stock.ts": text(30_000) });
  commit(dir);
  git(dir, "checkout", "-q", "main");
  stage(dir, { "src/orders.ts": text(2_000) });
  commit(dir);

  const passed = run(dir, "--base", "origin-main");
  assert.equal(passed.status, 0, passed.out);
  assert.match(passed.out, new RegExp(`against the merge-base ${start.slice(0, 12)} `));
});

test("an executable file over the cap is refused like any other", () => {
  const dir = repo({}, { "scripts/provision.sh": text(25_000) });
  git(dir, "update-index", "--chmod=+x", "scripts/provision.sh");

  for (const refused of bothCalls(dir)) assert.deepEqual(sizeLines(refused.out), ["size cap: scripts/provision.sh is over"]);
});

test("--staged measures the staged blob, never the working-tree file another session is editing", () => {
  const dir = repo({}, { "src/orders.ts": text(1_000), "src/stock.ts": text(25_000) });
  writeFileSync(join(dir, "src/orders.ts"), text(25_000));
  writeFileSync(join(dir, "src/stock.ts"), text(1_000));

  assert.deepEqual(sizeLines(run(dir, "--staged").out), ["size cap: src/stock.ts is over"]);
});

test("a repo's first commit has no merge-base, so each file over the cap in it is new", () => {
  const dir = mkdtempSync(join(tmpdir(), "size-cap-"));
  git(dir, "init", "-q", "-b", "main");
  stage(dir, { "src/orders.ts": text(25_000) });

  const refused = run(dir, "--staged");
  assert.deepEqual(sizeLines(refused.out), ["size cap: src/orders.ts is over"]);
  git(dir, "commit", "-q", "--no-verify", "-m", "the first commit");
  assert.match(run(dir).out, /^size cap: 1 refusal$/m);
});

/* ----------------------------------------------------------------- each kind's own recipe */

const KINDS = {
  "src/orders.test.ts": "test",
  "app/order.component.spec.ts": "test",
  "Backend/OrderLifecycleTests.cs": "test",
  "app/order.component.html": "template",
  "docs/plans/market-pricing-plan.md": "markdown",
  "docs/guide.mdx": "markdown",
  "glossary/orders.md": "glossary",
  ".claude/skills/wings/SKILL.md": "skill",
  ".claude/skills/wings/references/api.md": "skill",
  "CLAUDE.md": "resident",
  "pa/AGENTS.md": "resident",
  ".claude/skills/CLAUDE.md": "resident",
  ".claude/rules/orders.md": "resident",
  ".claude/rules/admin/pages.md": "resident",
  ".github/workflows/build.yml": "data",
  "messages/sr.json": "data",
  "Backend/OrderLifecycle.cs": "code",
  ".claude/skills/restock/scripts/build_order.py": "code",
};

test("each kind of file prints only its own recipe, read from its path, a resident file's without the split, and always the footer", () => {
  const dir = repo({}, Object.fromEntries(Object.keys(KINDS).map((path) => [path, text(25_000)])));

  for (const refused of bothCalls(dir)) {
    assert.equal(refused.status, 1);
    const blocks = refused.out.split(/^(?=size cap: )/m).filter((block) => / is 25,000 bytes/.test(block));
    assert.equal(blocks.length, Object.keys(KINDS).length);
    for (const block of blocks) {
      const path = block.slice("size cap: ".length, block.indexOf(" is "));
      const header = `size cap: ${path} is 25,000 bytes = 6,250 tokens (bytes/4); on the merge-base: no such file.`;
      const advice = KINDS[path] === "resident" ? RECIPES.resident : `${SPLIT}\n\n${RECIPES[KINDS[path]]}`;
      assert.equal(block, `${header}\n\nThe cap is 5,000 tokens (20,000 bytes).\n\n${advice}\n\n${FOOTER}\n\n`, path);
    }
  }
});

/* -------------------------------------------------------------------------- the size-cap mark */

test("a size-cap mark narrows its own file's cap: one byte over is refused naming the mark, the cap itself passes", () => {
  const dir = repo({ ".gitattributes": "/CLAUDE.md size-cap=10000\n" }, { "CLAUDE.md": text(10_001), "docs/CLAUDE.md": text(15_000) });

  for (const refused of bothCalls(dir)) {
    assert.equal(
      refused.out,
      "size cap: CLAUDE.md is 10,001 bytes = 2,501 tokens (bytes/4); on the merge-base: no such file.\n\n" +
        `Its cap is 2,500 tokens (10,000 bytes), narrowed by its size-cap mark in .gitattributes.\n\n${RECIPES.resident}\n\n${FOOTER}\n\nsize cap: 1 refusal\n`,
    );
  }
  stage(dir, { "CLAUDE.md": text(10_000) });
  for (const passed of bothCalls(dir)) assert.equal(passed.status, 0, passed.out);
});

test("a new size-cap mark that widens a cap is refused, a mark raised or unset alike; one that narrows further passes", () => {
  const head = { ".gitattributes": "a.md size-cap=2000\nb.md size-cap=2000\nc.md size-cap=2000\n", "a.md": "a\n", "b.md": "b\n", "c.md": "c\n" };
  const dir = repo(head, { ".gitattributes": "a.md size-cap=3000\nb.md -size-cap\nc.md size-cap=1000\n" });

  for (const refused of bothCalls(dir)) {
    assert.equal(refused.status, 1);
    assert.equal(
      refused.out,
      `size cap: a.md: its cap is 3,000 bytes; on the merge-base: 2,000 bytes.\n\n${WIDENED_FIX}\n\n` +
        `size cap: b.md: its cap is 20,000 bytes; on the merge-base: 2,000 bytes.\n\n${WIDENED_FIX}\n\nsize cap: 2 refusals\n`,
    );
  }
});

test("a new mark that narrows a cap admits the old file it puts over, in the commit that narrows; a file that also grew past the old cap is refused", () => {
  const dir = repo({ "docs/CLAUDE.md": text(15_000), "CLAUDE.md": text(15_000) }, { ".gitattributes": "CLAUDE.md size-cap=10000\n", "CLAUDE.md": text(25_000) });

  for (const judged of bothCalls(dir)) {
    assert.equal(judged.status, 1);
    assert.deepEqual(sizeLines(judged.out), ["size cap: CLAUDE.md is over", "size cap: docs/CLAUDE.md is over"]);
    assert.match(judged.out, /^size cap: docs\/CLAUDE\.md is 15,000 bytes = .*; on the merge-base: 15,000 bytes\. Admitted: this change tightens the rule\.$/m);
    assert.match(judged.out, /^size cap: 1 refusal$/m);
  }
  stage(dir, { "CLAUDE.md": text(5_000) });
  for (const passed of bothCalls(dir)) assert.equal(passed.status, 0, passed.out);
});

test("a commit that narrows a cap and also grows a file past the new cap is refused, though the file fits the old cap", () => {
  const dir = repo({ "docs/CLAUDE.md": text(1_000) }, { ".gitattributes": "CLAUDE.md size-cap=10000\n", "docs/CLAUDE.md": text(15_000) });

  for (const refused of bothCalls(dir)) {
    assert.equal(refused.status, 1);
    assert.match(refused.out, /^size cap: docs\/CLAUDE\.md is 15,000 bytes = .*; on the merge-base: 1,000 bytes\.$/m);
  }
});

test("a new size-cap mark that narrows nothing is refused, however small its file; one the merge-base holds passes", () => {
  const dir = repo({}, { ".gitattributes": "a.md size-cap=10,000\nb.md size-cap=20000\nc.md size-cap\nd.md -size-cap\n", "a.md": "a\n", "b.md": "b\n", "c.md": "c\n", "d.md": "d\n" });
  const bad = ["a.md: its mark size-cap=10,000", "b.md: its mark size-cap=20000", "c.md: its mark size-cap"].map(
    (id) => `size cap: ${id} is a mark that narrows nothing; on the merge-base: no such mark.\n\n${BAD_MARK}\n`,
  );

  for (const refused of bothCalls(dir)) assert.equal(refused.out, `${bad.join("\n")}\nsize cap: 3 refusals\n`);
  stage(dir, { "a.md": "a, edited\n" });
  for (const passed of bothCalls(dir)) assert.equal(passed.status, 0, passed.out);
});

/* ------------------------------------------------------------------ the linguist-generated mark */

test("a new linguist-generated line for a hand-written file is refused, and one for a file a repo script writes passes", () => {
  const head = { "notes/big.txt": text(40_000), "out/data.json": text(40_000), "scripts/build.mjs": 'writeFileSync("out/data.json", data);\n' };
  const dir = repo(head, { ".gitattributes": "notes/big.txt linguist-generated\nout/data.json linguist-generated=true\n" });

  for (const refused of bothCalls(dir)) {
    assert.equal(
      refused.out,
      "size cap: .gitattributes: notes/big.txt linguist-generated is a mark that exempts files from the cap, and no script of this repo names " +
        `notes/big.txt or big.txt; on the merge-base: no such line.\n\n${EXEMPTION_FIX}\n\nsize cap: 1 refusal\n`,
    );
  }
});

test("a script names a linguist-generated pattern by its literal part or a file name in it; Markdown and generated files are no script", () => {
  const head = {
    ".gitattributes": "docs/made.md linguist-generated\n",
    "docs/made.md": "Written from api/client/*.gen.ts.\n",
    "docs/how.md": "The tool writes .proto.cs files.\n",
    "scripts/codegen.sh": "dotnet run > Frontend/src/app/generated/entities.ts\n",
  };
  const dir = repo(head, { ".gitattributes": `${head[".gitattributes"]}api/client/*.gen.ts linguist-generated\nFrontend/src/app/generated/** linguist-generated\n**/*.proto.cs linguist-generated\n` });

  for (const judged of bothCalls(dir)) {
    assert.equal(judged.status, 1);
    assert.match(judged.out, /^size cap: \.gitattributes: api\/client\/\*\.gen\.ts linguist-generated is a mark that exempts files from the cap, and no script of this repo names api\/client or \.gen\.ts;/m);
    assert.match(judged.out, /^size cap: \.gitattributes: \*\*\/\*\.proto\.cs linguist-generated is /m);
    assert.match(judged.out, /^size cap: 2 refusals$/m);
  }
});

test("a new linguist-vendored, -diff or binary line, or a macro that sets one, is refused like a linguist-generated one", () => {
  const head = { "big.js": text(40_000), "lib/other.js": text(40_000), "notes.txt": text(40_000), "data.csv": text(40_000) };
  const dir = repo(head, { ".gitattributes": "[attr]made linguist-generated\nbig.js made\nlib/** linguist-vendored\nnotes.txt -diff\ndata.csv binary\n" });

  for (const refused of bothCalls(dir)) {
    const ids = [...refused.out.matchAll(/^size cap: \.gitattributes: (.+?) is a mark that exempts files from the cap/gm)].map(([, id]) => id);
    assert.deepEqual(ids, ["big.js made", "data.csv binary", "lib/** linguist-vendored", "notes.txt -diff"]);
    assert.doesNotMatch(refused.out, / is [\d,]+ bytes = /, "the marks exempt the files themselves");
  }
});

test("a script names a line only outside tests and fixtures, and only by a name of 6 characters, or one with a dot", () => {
  const head = { "src/big.ts": text(40_000), "src/big.test.ts": 'read("src/big.ts")\n', "scripts/x.mjs": 'join("src", "out")\n' };
  const dir = repo(head, { ".gitattributes": "src/big.ts linguist-generated\nsrc/** linguist-generated\n" });

  for (const refused of bothCalls(dir)) assert.match(refused.out, /^size cap: 2 refusals$/m);
});

test("a linguist-generated line the merge-base holds passes, also for a new file it matches, and a file it marks is exempt from the cap", () => {
  const head = { ".gitattributes": "pnpm-lock.yaml linguist-generated\nmanual/** linguist-vendored\nhand.ts -linguist-generated\nempty.ts linguist-generated=\n" };
  const dir = repo(head, { "pnpm-lock.yaml": text(90_000), "manual/bank.md": text(90_000), "hand.ts": text(25_000), "empty.ts": text(25_000) });

  for (const refused of bothCalls(dir)) assert.deepEqual(sizeLines(refused.out), ["size cap: empty.ts is over", "size cap: hand.ts is over"]);
});

test("a mark in a person's global attributes file exempts nothing", () => {
  const dir = repo({}, { "api.ts": text(25_000) });
  writeFileSync(join(dir, "global-attributes"), "api.ts linguist-generated\n");
  git(dir, "config", "core.attributesFile", join(dir, "global-attributes"));

  for (const refused of bothCalls(dir)) assert.equal(refused.status, 1);
});

test("a file git treats as binary is skipped: a NUL in its first 8,000 bytes, or a binary or -diff mark", () => {
  const nulAt = (offset) => Buffer.concat([Buffer.from(text(offset)), Buffer.from([0]), Buffer.from(text(30_000))]);
  const head = { ".gitattributes": "*.pdf binary\n*.xlsx -diff\n" };
  const dir = repo(head, { "slike/1.png": nulAt(10), "slike/2.png": nulAt(7_999), "manual.pdf": text(30_000), "prices.xlsx": text(30_000), "late-nul.txt": nulAt(8_000) });

  for (const refused of bothCalls(dir)) assert.deepEqual(sizeLines(refused.out), ["size cap: late-nul.txt is over"]);
});

/* ------------------------------------------------------------------- a repo's own guides */

test("a repo's .size-cap.json guide prints under its kind's recipe, read from the judged tree; a kind it leaves out prints none", () => {
  const settings = JSON.stringify({ guides: { resident: 'docs/rules.md → "Lines"' } });
  const dir = repo({}, { ".size-cap.json": settings, "CLAUDE.md": text(25_000), "src/orders.ts": text(25_000) });
  writeFileSync(join(dir, ".size-cap.json"), JSON.stringify({ guides: { code: "unstaged.md" } }));

  for (const refused of bothCalls(dir)) {
    assert.equal(refused.status, 1);
    const cap = "The cap is 5,000 tokens (20,000 bytes).";
    assert.ok(refused.out.includes(`${cap}\n\n${RECIPES.resident}\n\nThis repo's guide: docs/rules.md → "Lines".\n\n${FOOTER}\n`), refused.out);
    assert.ok(refused.out.includes(`${cap}\n\n${SPLIT}\n\n${RECIPES.code}\n\n${FOOTER}\n`), refused.out);
  }
});

test("a .size-cap.json the check cannot read stops it with exit 2, never a pass", () => {
  const shape = `size cap: .size-cap.json holds ${SETTINGS_SHAPE}, each kind one of code, test, template, markdown, glossary, skill, resident, data\n`;
  for (const settings of ['{ "guides": { "residnet": "a.md" } }', '{ "guides": { "resident": 1 } }', '{ "guide": {} }', '{ "guides": null }', "[]"]) {
    assert.deepEqual(run(repo({}, { ".size-cap.json": settings }), "--staged"), { status: 2, out: shape, items: [] }, settings);
  }
  const broken = run(repo({ ".size-cap.json": "{ guides" }));
  assert.equal(broken.status, 2);
  assert.match(broken.out, /^size cap: \.size-cap\.json is not JSON \(/);
});

test("a call it cannot run stops with exit 2, never a pass", () => {
  const dir = repo({});
  const stop = (out) => ({ status: 2, out: `size cap: ${out}\n`, items: [] });

  assert.deepEqual(run(dir, "--stagd"), stop("unknown option --stagd"));
  assert.deepEqual(run(dir, "--base"), stop("--base needs a ref"));
  assert.deepEqual(run(dir, "--staged", "--base", "HEAD"), stop("--staged and --base each run alone"));
  assert.deepEqual(run(dir, "--base", "0123456789abcdef0123456789abcdef01234567"), stop("--base 0123456789abcdef0123456789abcdef01234567 names no commit in this repo"));
});

test("breaksOn gives a tree's files over their cap and its marks that break a rule on their own, each with its files, size and fix", () => {
  const dir = repo({ ".gitattributes": "a.md size-cap=10,000\n", "a.md": "a\n", "big.md": text(20_001), "small.md": text(20_000) });
  const head = git(dir, "rev-parse", "HEAD");

  const breaks = breaksOn({ ref: head, name: "HEAD", cwd: dir });

  assert.deepEqual(
    breaks.map(({ id, paths, bytes }) => ({ id, paths, bytes })),
    [
      { id: "big.md", paths: ["big.md"], bytes: 20_001 },
      { id: "a.md: its mark size-cap=10,000", paths: ["a.md"], bytes: 0 },
    ],
  );
  assert.ok(breaks[0].fix.includes(RECIPES.markdown), "a file's fix is its kind's recipe, as its refusal prints it");
  assert.equal(breaks[1].fix, BAD_MARK);
});
