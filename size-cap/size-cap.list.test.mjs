// Pins the Over-cap list at the Size cap's CLI: its folder of entries, one empty file each, and the
// one-file list of a repo that has not moved it yet. Each test builds a real git repo in a temp
// folder, as size-cap.test.mjs does. Its builders: size-cap.fixtures.mjs.
//
//   node --test size-cap/size-cap.list.test.mjs

import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { ADDED, commit, entries, git, KEEP, LISTED, merge, NOT_ENTRY, repo, run, sizeLines, stage, text, UNKEPT, unlisted } from "./size-cap.fixtures.mjs";

const OVER = text(40_000);

test("a listed file over the cap passes, as the commit grows it or marks it generated", () => {
  const dir = repo({ ...entries("src/orders.ts", "src/api.ts"), "src/orders.ts": OVER, "src/api.ts": OVER }, { "src/orders.ts": text(41_000), ".gitattributes": "src/api.ts linguist-generated\n" });

  assert.equal(run(dir, "--staged").status, 0);
  const base = commit(dir);
  assert.equal(run(dir, "--base", base).status, 0);
});

test("a listed file now under the cap, deleted or renamed is refused until the same commit removes its entry", () => {
  const head = { ...entries("src/a.ts", "src/b.ts", "src/c.ts"), "src/a.ts": OVER, "src/b.ts": OVER, "src/c.ts": OVER };
  const dir = repo(head, { "src/a.ts": text(3_000), "src/b.ts": null, "src/c.ts": null, "src/c/orders.ts": OVER });

  const refused = run(dir, "--staged");

  assert.equal(refused.status, 1);
  const lines = [LISTED("src/a.ts"), LISTED("src/b.ts"), LISTED("src/c.ts"), "size cap: src/c/orders.ts is over"];
  assert.deepEqual(sizeLines(refused.out), lines);
  const base = commit(dir);
  assert.deepEqual(sizeLines(run(dir, "--base", base).out), lines);

  stage(dir, { ...unlisted("src/a.ts", "src/b.ts", "src/c.ts"), "src/c/orders.ts": null });
  assert.equal(run(dir, "--staged").status, 0);
  assert.equal(run(dir, "--base", commit(dir)).status, 0);
});

test("an entry the commit adds is refused, a rename's new path included, and the list's first commit adds none", () => {
  const dir = repo(
    { ...entries("src/a.ts"), "src/a.ts": OVER },
    { ...unlisted("src/a.ts"), ...entries("src/a/orders.ts", "src/new.ts"), "src/a.ts": null, "src/a/orders.ts": OVER, "src/new.ts": OVER },
  );

  const refused = run(dir, "--staged");

  assert.equal(refused.status, 1);
  assert.deepEqual(sizeLines(refused.out), [ADDED("src/a/orders.ts"), ADDED("src/new.ts")]);
  const base = commit(dir);
  assert.deepEqual(sizeLines(run(dir, "--base", base).out), [ADDED("src/a/orders.ts"), ADDED("src/new.ts")]);
  assert.equal(run(dir).status, 0, "with no base, no entry counts as added");

  const installing = repo({ "src/a.ts": OVER }, entries("src/a.ts"));
  assert.equal(run(installing, "--staged").status, 0);
  assert.equal(run(installing, "--base", commit(installing)).status, 0);
});

test("an emptied list keeps its folder, so an entry it removed and added again is refused", () => {
  const dir = repo({ ...entries("src/a.ts"), "src/a.ts": OVER }, { ...unlisted("src/a.ts"), "src/a.ts": null });
  commit(dir);
  stage(dir, { ...entries("src/a.ts", "src/b.ts"), "src/a.ts": OVER, "src/b.ts": OVER });

  assert.deepEqual(sizeLines(run(dir, "--staged").out), [ADDED("src/a.ts"), ADDED("src/b.ts")]);
  assert.deepEqual(sizeLines(run(dir, "--base", commit(dir)).out), [ADDED("src/a.ts"), ADDED("src/b.ts")]);
});

test("a list written again after a commit deleted its folder is compared with the last list, so it still only shrinks", () => {
  const dir = repo({ ...entries("src/a.ts"), "src/a.ts": OVER }, { ".over-cap-list": null });
  commit(dir);
  stage(dir, { ...entries("src/a.ts", "src/b.ts"), "src/b.ts": OVER });

  assert.deepEqual(sizeLines(run(dir, "--staged").out), [ADDED("src/b.ts")]);
  assert.deepEqual(sizeLines(run(dir, "--base", commit(dir)).out), [ADDED("src/b.ts")]);
});

test("a folder without its .gitkeep is refused when the commit touches the folder, and always in whole-tree mode", () => {
  const dir = repo({ ...entries("src/a.ts", "src/b.ts"), "src/a.ts": OVER, "src/b.ts": OVER }, { [KEEP]: null });

  assert.deepEqual(sizeLines(run(dir, "--staged").out), [UNKEPT]);
  commit(dir);
  stage(dir, { "README.md": "a repo, edited\n" });
  assert.equal(run(dir, "--staged").status, 0, "a commit that leaves the folder alone");
  assert.deepEqual(sizeLines(run(dir, "--base", commit(dir)).out), [UNKEPT]);
});

test("an entry the commit removes while its file stays over the cap is refused, though the commit leaves the file alone", () => {
  const dir = repo({ ...entries("src/a.ts", "src/b.ts"), "src/a.ts": OVER, "src/b.ts": OVER }, unlisted("src/a.ts"));

  assert.deepEqual(sizeLines(run(dir, "--staged").out), ["size cap: src/a.ts is over"]);
});

test("whole-tree mode judges every entry against the tree, whatever the commit touched", () => {
  const dir = repo({ ...entries("src/gone.ts", "src/small.ts"), "src/small.ts": text(1_000) }, { "README.md": "a repo, edited\n" });

  assert.equal(run(dir, "--staged").status, 0);
  const base = commit(dir);
  assert.deepEqual(sizeLines(run(dir, "--base", base).out), [LISTED("src/gone.ts"), LISTED("src/small.ts")]);
});

test("a file in the list's folder whose name does not end in .entry is refused, since it names no path", () => {
  const dir = repo({ ...entries("src/a.ts"), "src/a.ts": OVER }, { ".over-cap-list/src/b.ts": "" });

  assert.deepEqual(sizeLines(run(dir, "--staged").out), [NOT_ENTRY(".over-cap-list/src/b.ts")]);
  commit(dir);
  stage(dir, { "README.md": "a repo, edited\n" });
  assert.equal(run(dir, "--staged").status, 0, "a commit that leaves the stray alone");
  assert.deepEqual(sizeLines(run(dir, "--base", commit(dir)).out), [NOT_ENTRY(".over-cap-list/src/b.ts")]);
});

test("the one-file list of a repo that has not moved it yet is read as the same list, its lines CRLF or not", () => {
  const head = { ".over-cap-list": "src/a.ts\r\nsrc/b.ts\n", "src/a.ts": OVER, "src/b.ts": OVER };
  const dir = repo(head, { "src/a.ts": text(41_000), "src/new.ts": OVER });

  assert.deepEqual(sizeLines(run(dir, "--staged").out), ["size cap: src/new.ts is over"]);
  stage(dir, { ".over-cap-list": "src/a.ts\nsrc/b.ts\nsrc/new.ts\n" });
  assert.deepEqual(sizeLines(run(dir, "--staged").out), [ADDED("src/new.ts")]);
  assert.deepEqual(sizeLines(run(dir, "--base", commit(dir)).out), [ADDED("src/new.ts")]);
});

test("the commit that moves a one-file list into entries adds no entry and passes", () => {
  const dir = repo({ ".over-cap-list": "src/a.ts\nsrc/b.ts\n", "src/a.ts": OVER, "src/b.ts": OVER }, { ".over-cap-list": null });
  stage(dir, entries("src/a.ts", "src/b.ts"));

  assert.equal(run(dir, "--staged").status, 0);
  assert.equal(run(dir, "--base", commit(dir)).status, 0);
});

test("two changes that each remove an entry, or each add one, merge with no conflict", () => {
  const head = { ...entries("src/a.ts", "src/b.ts", "src/c.ts"), "src/a.ts": OVER, "src/b.ts": OVER, "src/c.ts": OVER };
  const removes = merge(head, { ...unlisted("src/a.ts"), "src/a.ts": null }, { ...unlisted("src/b.ts"), "src/b.ts": null });
  assert.equal(removes.status, 0, removes.out);
  assert.equal(run(removes.dir).status, 0, "the merged tree passes the Size cap");
  assert.deepEqual(readdirSync(join(removes.dir, ".over-cap-list/src")), ["c.ts.entry"]);

  const adds = merge(head, entries("src/d.ts"), entries("src/e.ts"));
  assert.equal(adds.status, 0, adds.out);
});

test("--write-list writes an entry for each judged file over the cap in the staged tree, and the commit adding them passes", () => {
  const dir = repo(
    { "src/b.ts": text(30_000), "src/a.ts": text(25_000), "src/small.ts": text(100), "pnpm-lock.yaml": text(90_000) },
    { ".gitattributes": "pnpm-lock.yaml linguist-generated\n", "docs/z.md": text(21_000) },
  );
  writeFileSync(join(dir, "src/small.ts"), text(30_000));

  const wrote = run(dir, "--write-list");

  assert.deepEqual(wrote, { status: 0, out: "size cap: wrote .over-cap-list/, 3 files over the cap\n" });
  const listed = readdirSync(join(dir, ".over-cap-list"), { recursive: true }).filter((name) => !statSync(join(dir, ".over-cap-list", name)).isDirectory());
  assert.deepEqual(listed.sort(), [".gitkeep", "docs/z.md.entry", "src/a.ts.entry", "src/b.ts.entry"]);
  git(dir, "add", "-A", ".over-cap-list");
  assert.equal(run(dir, "--staged").status, 0);
  assert.equal(run(dir, "--base", commit(dir)).status, 0);
});

test("--write-list with no file over the cap still writes the list, so a later entry counts as added", () => {
  const dir = repo({ "src/small.ts": text(100) });

  assert.deepEqual(run(dir, "--write-list"), { status: 0, out: "size cap: wrote .over-cap-list/, 0 files over the cap\n" });
  git(dir, "add", "-A", ".over-cap-list");
  commit(dir);
  stage(dir, { ...entries("src/big.ts"), "src/big.ts": OVER });
  assert.deepEqual(sizeLines(run(dir, "--staged").out), [ADDED("src/big.ts")]);
});

test("a repo's first commit is judged like any other", () => {
  const dir = mkdtempSync(join(tmpdir(), "size-cap-"));
  git(dir, "init", "-q", "-b", "main");
  stage(dir, { "src/orders.ts": text(25_000), ...entries("src/orders.ts") });

  assert.equal(run(dir, "--staged").status, 0);
  stage(dir, unlisted("src/orders.ts"));
  assert.deepEqual(sizeLines(run(dir, "--staged").out), ["size cap: src/orders.ts is over"]);
});
