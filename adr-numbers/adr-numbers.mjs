#!/usr/bin/env node
// ADR numbers: no two ADRs share a number. A citation such as "ADR 0007" then names one ADR.
// An ADR is a file `docs/adr/NNNN-<slug>.md` right in that folder.
//
//   node adr-numbers.mjs --staged   a pre-commit hook's call: the index
//   node adr-numbers.mjs            CI's call: HEAD's tree
//
// It judges the whole tree, not a change. It exits 1 and prints each shared number and its files.
// It exits 0 when no number is shared. It exits 2 when git fails or an argument is unknown.

import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

const ADR = /^docs\/adr\/(\d{4})-[^/]+\.md$/;

/** The fix text of a refusal. */
export const SHARED_NUMBER =
  "Each ADR needs its own number. Keep the number of the ADR that landed first. Give each other ADR a\n" +
  "new number, and move each citation of it to that number.";

/** The ADRs of `paths` grouped by number: a Map from each number that two or more share to their paths, sorted. */
export function sharedNumbers(paths) {
  const byNumber = new Map();
  for (const path of paths) {
    const number = ADR.exec(path)?.[1];
    if (number) byNumber.set(number, [...(byNumber.get(number) ?? []), path]);
  }
  const shared = [...byNumber].filter(([, group]) => group.length > 1).sort(([a], [b]) => a.localeCompare(b));
  return new Map(shared.map(([number, group]) => [number, group.toSorted()]));
}

function pathsOf(args) {
  // Paths from the repo's top, from any folder: `--full-name` and `--full-tree` with a `:(top)` path.
  const calls = new Map([
    ["--staged", ["ls-files", "-z", "--full-name"]],
    [undefined, ["ls-tree", "-r", "-z", "--name-only", "--full-tree", "HEAD"]],
  ]);
  const command = args.length <= 1 ? calls.get(args[0]) : undefined;
  if (!command) {
    console.error(`adr numbers: unknown arguments: ${args.join(" ")}; give --staged or nothing`);
    process.exit(2);
  }
  const { status, stdout, stderr } = spawnSync("git", ["-c", "core.quotePath=false", ...command, "--", ":(top)docs/adr/"], { encoding: "utf8", maxBuffer: 1 << 26 });
  if (status !== 0) {
    console.error(`adr numbers: git ${command.join(" ")} failed: ${stderr.trim()}`);
    process.exit(2);
  }
  // A Set, since the index lists a conflicted path once for each of its stages.
  return [...new Set(stdout.split("\0").filter(Boolean))];
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const shared = sharedNumbers(pathsOf(process.argv.slice(2)));
  for (const [number, group] of shared) console.log(`adr numbers: ${number} is the number of ${group.length} ADRs: ${group.join(", ")}`);
  console.log(shared.size ? `\n${SHARED_NUMBER}` : "adr numbers: each ADR has its own number");
  process.exitCode = shared.size ? 1 : 0;
}
