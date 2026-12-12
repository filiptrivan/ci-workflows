#!/usr/bin/env node
// `ratchet report`: the Ratchet module's report (report.mjs) over each repo's Base branch and the
// Merge queue's stored readings (ticket pacms-workspace#4741).
//
//   node ci-workflows/ratchet/report-cli.mjs [--repo <name>=<path>]… [--weeks <n>] [--store <dir>] [--now <ISO time>] [--json]
//
// - Each rule's count: the rule's breaks on the Base branch commit of each repo at the end of each
//   week, read from git history, so the report needs no stored count. The Base branch is the
//   clone's `origin/HEAD`, else its `HEAD`; fetch first for an up-to-date count.
// - The gate's times: the `gate` of each stored reading (readings.mjs's header), one for each Merge
//   group, though each repo the group landed holds a copy of it.
// - `--repo`: each repo to count, by its name and the path of its clone. With none, each clone of
//   DEFAULT_REPOS that the umbrella above this ci-workflows clone holds.
// - `--json`: the report as report.mjs `ratchetReport` gives it, for the Improvement session and the
//   Ratchet ticket job, in place of the text.
//
// A rule is counted here once its module gives `breaksOn(tree)`. A measured rule (a test budget, a
// Mutation score) adds its count from the stored readings once it moves onto the module.
//
// Exits 0 with the report, 2 when it cannot read (a wrong option, a path that is no git clone, a
// stored reading that is no JSON).

import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { breaksOn as planBreaksOn } from "../no-new-plans/no-new-plans.mjs";
import { breaksOn as sizeCapBreaksOn } from "../size-cap/size-cap.mjs";
import { READINGS_DIR } from "./readings.mjs";
import { ratchetReport, reportText } from "./report.mjs";
import { CannotRun } from "./trees.mjs";

/** The rules the report counts on a tree, each `{ name, breaksOn(tree) }`. */
export const TREE_RULES = [
  { name: "size cap", breaksOn: sizeCapBreaksOn },
  { name: "no new plans", breaksOn: planBreaksOn },
];

/** The repos the report counts with no --repo, by name and their folder in the umbrella. */
export const DEFAULT_REPOS = [
  ["umbrella", "."],
  ["pa-cms", "pa-cms"],
  ["pa-storefront", "pa-storefront"],
  ["spiderly", "spiderly"],
  ["spiderly-website", "spiderly-website"],
  ["ci-workflows", "ci-workflows"],
];

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

/** git's stdout in `dir`, trimmed, or null when git fails. */
const gitIn = (dir, args) => {
  const run = spawnSync("git", ["-C", dir, ...args], { encoding: "utf8" });
  return run.status === 0 ? run.stdout.trim() : null;
};

/**
 * Each count of `rules` in the clone at `dir`, named `repo`: `{ rule, repo, at, breaks }` for each
 * week's end of `times` (ms) at which its Base branch has a commit, `at` that week's end. It reads
 * the trees through ratchet/trees.mjs, which runs git in the process's folder, so it runs in `dir`.
 */
export function countsIn(repo, dir, rules, times) {
  if (gitIn(dir, ["rev-parse", "--git-dir"]) === null) throw new CannotRun(`--repo ${repo}=${dir}: no git clone`);
  const ref = gitIn(dir, ["rev-parse", "--verify", "--quiet", "origin/HEAD"]) ?? gitIn(dir, ["rev-parse", "--verify", "HEAD"]);
  if (!ref) throw new CannotRun(`${repo}: no origin/HEAD and no HEAD in ${dir}`);
  const back = process.cwd();
  process.chdir(dir);
  try {
    return times.flatMap((time) => {
      const commit = gitIn(dir, ["rev-list", "-n", "1", "--first-parent", `--before=${Math.floor(time / 1000)}`, ref]);
      if (!commit) return [];
      const tree = { ref: commit, name: commit.slice(0, 12) };
      return rules.map(({ name, breaksOn }) => ({ rule: name, repo, at: new Date(time).toISOString(), breaks: breaksOn(tree) }));
    });
  } finally {
    process.chdir(back);
  }
}

/**
 * Each gate run that the stored readings in `store` hold: `{ at, seconds }`, once for each Merge
 * group (its `startedAt`), though each repo it landed holds a copy. A store that does not exist
 * holds none.
 */
export function gatesIn(store) {
  if (!existsSync(store)) return [];
  const runs = new Map();
  for (const repo of readdirSync(store, { withFileTypes: true }).filter((entry) => entry.isDirectory())) {
    for (const name of readdirSync(join(store, repo.name)).filter((file) => file.endsWith(".json"))) {
      const path = join(store, repo.name, name);
      let reading;
      try {
        reading = JSON.parse(readFileSync(path, "utf8"));
      } catch (error) {
        throw new CannotRun(`${path} is no reading: ${error.message}`);
      }
      const gate = reading?.gate;
      if (gate && typeof gate.startedAt === "string" && typeof gate.seconds === "number") runs.set(gate.startedAt, { at: gate.startedAt, seconds: gate.seconds });
    }
  }
  return [...runs.values()];
}

/** The options of `argv`: `{ repos, weeks, store, now, json }`. Throws CannotRun on a wrong one. */
export function optionsOf(argv, { umbrella }) {
  const options = { repos: [], weeks: 8, store: READINGS_DIR, now: new Date().toISOString(), json: false };
  for (let at = 0; at < argv.length; at++) {
    const flag = argv[at];
    if (flag === "--json") {
      options.json = true;
      continue;
    }
    if (!["--repo", "--weeks", "--store", "--now"].includes(flag)) throw new CannotRun(`unknown option ${flag}`);
    if (at + 1 === argv.length) throw new CannotRun(`${flag} needs a value`);
    const value = argv[++at];
    if (flag === "--repo") {
      const equals = value.indexOf("=");
      if (equals < 1) throw new CannotRun(`--repo takes <name>=<path>, not ${value}`);
      options.repos.push([value.slice(0, equals), resolve(value.slice(equals + 1))]);
    } else if (flag === "--weeks") {
      options.weeks = Number(value);
      if (!Number.isInteger(options.weeks) || options.weeks < 2) throw new CannotRun(`--weeks takes a whole number of 2 or more, not ${value}`);
    } else if (flag === "--store") options.store = resolve(value);
    else if (Number.isNaN(Date.parse(value))) throw new CannotRun(`--now takes an ISO time, not ${value}`);
    else options.now = new Date(value).toISOString();
  }
  if (options.repos.length === 0) options.repos = DEFAULT_REPOS.map(([name, folder]) => [name, join(umbrella, folder)]).filter(([, dir]) => existsSync(join(dir, ".git")));
  if (options.repos.length === 0) throw new CannotRun(`no repo to count: ${umbrella} holds no clone of ${DEFAULT_REPOS.map(([name]) => name).join(", ")}; name each with --repo <name>=<path>`);
  return options;
}

/** The run of `ratchet report` on `argv`: its exit code. */
export function reportMain(argv, { umbrella = join(dirname(fileURLToPath(import.meta.url)), "..", "..") } = {}) {
  try {
    const { repos, weeks, store, now, json } = optionsOf(argv, { umbrella });
    const end = Date.parse(now);
    // Each week's end, and the time two weeks before `now`, which the stalled rule reads.
    const times = Array.from({ length: Math.max(weeks, 3) }, (_, back) => end - back * WEEK_MS);
    const counts = repos.flatMap(([repo, dir]) => countsIn(repo, dir, TREE_RULES, times));
    const report = ratchetReport({ counts, gates: gatesIn(store), now, weeks });
    process.stdout.write(json ? `${JSON.stringify(report, null, 2)}\n` : reportText(report));
    return 0;
  } catch (error) {
    if (!(error instanceof CannotRun)) throw error;
    process.stderr.write(`ratchet report: ${error.message}\n`);
    return 2;
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = reportMain(process.argv.slice(2));
