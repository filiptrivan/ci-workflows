#!/usr/bin/env node
// `ratchet report`: the Ratchet module's report (report.mjs) over each repo's Base branch and the
// Merge queue's store (ticket pacms-workspace#4741).
//
//   node ci-workflows/ratchet/report-cli.mjs [--repo <name>=<path>]… [--weeks <n>] [--store <dir>] [--now <ISO time>] [--json | --breaks]
//
// - Each rule's count: the rule's breaks on the Base branch commit of each repo at the end of each
//   week, read from git history, so the report needs no stored count. The Base branch is the
//   clone's `origin/HEAD`, else its `HEAD`; fetch first for an up-to-date count.
// - The rules: each ci-workflows folder `<name>/` whose `<name>.mjs` gives `breaksOn(tree)`, its
//   breaks on one tree (ratchet.mjs `breaksOf`), and whose reusable workflow `.github/workflows/<name>.yml` a repo calls.
//   A repo is counted for a rule at a commit only when a workflow of that commit names the rule's
//   workflow, so no list says which repo runs which rule. A measured rule (a test budget) adds its
//   count from the stored readings once it moves onto the module. Known merges has
//   no count: a merge before its check came is no break, and its check refuses each later one, so a
//   Base branch holds none.
// - The gate's times: each checks run of the Merge queue in the store, with its checks and suites
//   (readings.mjs `gatesIn`).
// - `--repo`: each repo to count, by its name and the path of its clone. With none, the umbrella
//   above this ci-workflows clone, as `umbrella`, and each clone in its top folder, by its folder.
// - `--json`: the report as report.mjs `ratchetReport` gives it, for the Improvement session, in
//   place of the text.
// - `--breaks`: in place of the report, each break of each rule now, as JSON, for the Ratchet ticket
//   job (umbrella scripts/ratchet-tickets/): its id, value, the rule's fix text, its files and size,
//   and the commits of the last COMMIT_DAYS days that touch its files (`breaksIn`), which the job
//   ranks by. It reads no week before now, so it takes a few seconds.
//
// Exits 0 with the report, 2 when it cannot read (a wrong option, a path that is no git clone, a
// gate file that is no JSON).

import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { gatesIn, READINGS_DIR } from "./readings.mjs";
import { countTimes, ratchetReport, reportText } from "./report.mjs";
import { CannotRun, git, namesIn } from "./trees.mjs";

/** The ci-workflows clone this file is in. */
const CI_WORKFLOWS = join(dirname(fileURLToPath(import.meta.url)), "..");

const EXPORTS_BREAKS_ON = /^export (?:async )?(?:function|const) breaksOn\b/m;

/**
 * The rules of the ci-workflows clone at `root` that count on a tree: `{ name, workflow, breaksOn }`
 * for each `<folder>/<folder>.mjs` that exports `breaksOn` and has its `.github/workflows/<folder>.yml`.
 * A module whose text holds no such export is never imported.
 * Its name is the folder's, with spaces ("size cap").
 */
export async function treeRules(root = CI_WORKFLOWS) {
  const workflows = join(root, ".github", "workflows");
  const rules = [];
  for (const entry of readdirSync(root, { withFileTypes: true }).filter((each) => each.isDirectory()).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const module = join(root, entry.name, `${entry.name}.mjs`);
    if (!existsSync(module) || !existsSync(join(workflows, `${entry.name}.yml`))) continue;
    // Only a module that exports `breaksOn` is imported, since some checks run when imported.
    if (!EXPORTS_BREAKS_ON.test(readFileSync(module, "utf8"))) continue;
    const { breaksOn } = await import(pathToFileURL(module).href);
    if (typeof breaksOn === "function") rules.push({ name: entry.name.replaceAll("-", " "), workflow: `.github/workflows/${entry.name}.yml`, breaksOn });
  }
  return rules;
}

/** git's stdout in `cwd`, trimmed, or null when git fails. */
const gitOrNull = (args, cwd) => {
  try {
    return git(args, undefined, cwd).toString("utf8").trim();
  } catch (error) {
    if (error instanceof CannotRun) return null;
    throw error;
  }
};

/** The Base branch of the clone at `dir`, named `repo`: its `origin/HEAD`, else its `HEAD`. */
function baseOf(repo, dir) {
  if (gitOrNull(["rev-parse", "--git-dir"], dir) === null) throw new CannotRun(`--repo ${repo}=${dir}: no git clone`);
  const ref = gitOrNull(["rev-parse", "--verify", "--quiet", "origin/HEAD"], dir) ?? gitOrNull(["rev-parse", "--verify", "--quiet", "HEAD"], dir);
  if (!ref) throw new CannotRun(`${repo}: no origin/HEAD and no HEAD in ${dir}`);
  return ref;
}

/**
 * The commit of the Base branch `ref` in `dir` at `time` (ms), as a trees.mjs tree, and the rules of
 * `rules` that its workflows call: `{ tree, called }`, or null when the branch has no commit by then.
 */
function rulesAt(dir, ref, rules, time) {
  const commit = gitOrNull(["rev-list", "-n", "1", "--first-parent", `--before=${Math.floor(time / 1000)}`, ref], dir);
  if (!commit) return null;
  const tree = { ref: commit, name: commit.slice(0, 12), cwd: dir };
  const names = new Set(namesIn(tree, rules.map(({ workflow }) => workflow), [".github/workflows/"]).map(({ match }) => match));
  return { tree, called: rules.filter(({ workflow }) => names.has(workflow)) };
}

/**
 * Each count of `rules` in the clone at `dir`, named `repo`: `{ rule, repo, at, breaks }` for each
 * time of `times` (ms) at which its Base branch has a commit whose workflows call the rule's
 * workflow, `at` that time.
 */
export function countsIn(repo, dir, rules, times) {
  const ref = baseOf(repo, dir);
  return times.flatMap((time) => {
    const at = rulesAt(dir, ref, rules, time);
    if (!at) return [];
    return at.called.map(({ name, breaksOn }) => ({ rule: name, repo, at: new Date(time).toISOString(), breaks: breaksOn(at.tree).length }));
  });
}

/** The days back from now over which `--breaks` counts the commits that touch a break's files. */
export const COMMIT_DAYS = 30;

const DAY_MS = 24 * 60 * 60 * 1000;

/** How many non-merge commits of `ref` in `dir` since `since` (ms) touch each path. */
function commitsByPath(dir, ref, since) {
  const out = gitOrNull(["log", "--no-merges", "--format=%x00", "--name-only", `--since=${Math.floor(since / 1000)}`, ref], dir) ?? "";
  const counts = new Map();
  for (const commit of out.split("\0").slice(1)) {
    for (const path of new Set(commit.split("\n").filter(Boolean))) counts.set(path, (counts.get(path) ?? 0) + 1);
  }
  return counts;
}

/**
 * Each break of `rules` on the Base branch of the clone at `dir`, named `repo`, at `now` (an ISO
 * time): `{ rule, repo, id, value, fix, paths, bytes, commits }`, `commits` the most non-merge
 * commits of the last COMMIT_DAYS days that touch one of its `paths`. The Ratchet ticket job ranks
 * by them.
 */
export function breaksIn(repo, dir, rules, now) {
  const at = rulesAt(dir, baseOf(repo, dir), rules, Date.parse(now));
  if (!at) return [];
  const counts = commitsByPath(dir, at.tree.ref, Date.parse(now) - COMMIT_DAYS * DAY_MS);
  return at.called.flatMap(({ name, breaksOn }) =>
    breaksOn(at.tree).map((each) => ({ rule: name, repo, ...each, commits: Math.max(0, ...each.paths.map((path) => counts.get(path) ?? 0)) })),
  );
}

/** The repos of the umbrella at `umbrella`: itself, as `umbrella`, and each clone in its top folder. */
export function umbrellaRepos(umbrella) {
  if (!existsSync(join(umbrella, ".git"))) return [];
  const clones = readdirSync(umbrella, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(join(umbrella, entry.name, ".git")))
    .map((entry) => [entry.name, join(umbrella, entry.name)]);
  return [["umbrella", umbrella], ...clones.sort(([a], [b]) => (a < b ? -1 : 1))];
}

const VALUED = ["--repo", "--weeks", "--store", "--now"];
const SWITCHES = ["--json", "--breaks"];

/** The options of `argv`: `{ repos, weeks, store, now, json, breaks }`. Throws CannotRun on a wrong one. */
export function optionsOf(argv, { umbrella }) {
  const options = { repos: [], weeks: 8, store: READINGS_DIR, now: new Date().toISOString(), json: false, breaks: false };
  for (let at = 0; at < argv.length; at++) {
    const flag = argv[at];
    if (SWITCHES.includes(flag)) {
      options[flag.slice(2)] = true;
      continue;
    }
    if (!VALUED.includes(flag)) throw new CannotRun(`unknown option ${flag}`);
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
  if (options.repos.length === 0) options.repos = umbrellaRepos(umbrella);
  if (options.repos.length === 0) throw new CannotRun(`no repo to count: ${umbrella} is no git clone; name each repo with --repo <name>=<path>`);
  return options;
}

/** The run of `ratchet report` on `argv`: its exit code. */
export async function reportMain(argv, { umbrella = join(CI_WORKFLOWS, "..") } = {}) {
  try {
    const { repos, weeks, store, now, json, breaks } = optionsOf(argv, { umbrella });
    const rules = await treeRules();
    if (breaks) {
      const all = repos.flatMap(([repo, dir]) => breaksIn(repo, dir, rules, now));
      process.stdout.write(`${JSON.stringify({ now, commitDays: COMMIT_DAYS, breaks: all }, null, 2)}\n`);
      return 0;
    }
    const times = countTimes(now, weeks);
    const counts = repos.flatMap(([repo, dir]) => countsIn(repo, dir, rules, times));
    const report = ratchetReport({ counts, gates: gatesIn(store), now, weeks });
    process.stdout.write(json ? `${JSON.stringify(report, null, 2)}\n` : reportText(report));
    return 0;
  } catch (error) {
    if (!(error instanceof CannotRun)) throw error;
    process.stderr.write(`ratchet report: ${error.message}\n`);
    return 2;
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = await reportMain(process.argv.slice(2));
