#!/usr/bin/env node
// The Retired-pattern check: a use of a Retired pattern, a way of building that the repo's Target
// architecture retires, found by an ast-grep rule (umbrella ADR 0356 decision 10). It is an exact rule
// of the Ratchet module (ratchet/ratchet.mjs), so it refuses only a use that the change brings. An
// old use stays, and the merge-base holds the known uses: no list of uses lives in a repo.
//
// The rules: the judged tree's RULES_FILE, plain JSON, `{ "rules": [<rule>, ...] }`. A rule is an
// ast-grep rule (id, language, rule, message, and optionally files, ignores, constraints, utils,
// note), plus two keys of its own:
//   target   the line of the repo's Target architecture page that retires the pattern; a refusal
//            prints it
//   state    `record-only` or `refuses`. A new rule starts record-only: a change that brings its new
//            use passes, and the use goes to the helper record, where a cold reader judges it. The
//            rule moves to `refuses` after about 20 uses that the cold reader confirms (ADR 0356).
// Other keys of a rule (the Retired-pattern loop's count on the day it was added) pass to ast-grep as
// metadata. The same rules judge the change and its merge-base, so a rule that a change adds counts
// each use the merge-base has as known. They are the change's rules, and each rule a merge-base has
// that the change deletes; a rule refuses when the change or a merge-base says so (`judgingRules`).
// So a change never frees its own new use by loosening its rule's state or deleting the rule.
//
// A use's id is `<path>: <rule id> \`<its text>\``, its text's first line with its white space made
// one space; the second use of the same text in a file adds ` (2)`. So a use keeps its id when the
// lines around it move, and a new use is new.
//
// A record-only rule's new use is admitted, and printed as a Helper verdict line,
// `::helper-verdict::{"helper":"<rule id>","case":"<use id>","verdict":"hit"}`, which
// the repo's push lane sends to the helper record (umbrella scripts/retired-patterns/record-hits.mjs).
//
// ast-grep is pinned in this folder's package.json. The check installs it on first use
// (npm-pins/npm-pins.mjs), so no machine needs a provision step. Where the install fails (no npm, no
// network), it exits 2 and names the install command. RETIRED_PATTERNS_AST_GREP, when set, names the
// binary to run in place of the pin, and no install runs.
//
//   node retired-patterns.mjs --base <ref>   the push lane's call: HEAD against its merge-base with <ref>
//   node retired-patterns.mjs                CI's call with no base: HEAD against its parents
//
// `--staged` works as for every exact rule (ratchet/cli.mjs), but no pre-commit hook calls it: 27% of
// commits fail there already (ADR 0356). It judges only the files that differ between the change and
// a merge-base, since an unchanged file holds the same uses on both. Exits 1 printing every refusal,
// 0 otherwise, 2 when it cannot run.

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { installCommand, installPins } from "../npm-pins/npm-pins.mjs";
import { against, plural, ratchetMain } from "../ratchet/cli.mjs";
import { breaksOf, judge } from "../ratchet/ratchet.mjs";
import { blobsOf, CannotRun, filesOf, git, textAt } from "../ratchet/trees.mjs";

const NAME = "retired patterns";

/** The file of a repo that holds its rules, at the repo's root. */
export const RULES_FILE = ".retired-patterns.json";

/** A rule's states: a record-only rule admits a new use and records it; a refusing rule refuses it. */
const STATES = { recordOnly: "record-only", refuses: "refuses" };

/** What starts a Helper verdict line. */
export const HELPER_VERDICT_PREFIX = "::helper-verdict::";

// This folder, whose package.json pins ast-grep.
const HERE = dirname(fileURLToPath(import.meta.url));

/** The command that installs the pinned ast-grep by hand. */
export const INSTALL = installCommand(HERE);

// The file name extensions of each language a rule may name, as ast-grep reads them. The check
// writes only these files of a tree for ast-grep, so a repo's other files cost nothing. A rule in a
// language this table lacks stops the check: add its extensions here.
const EXTENSIONS = {
  bash: ["bash", "sh"],
  csharp: ["cs"],
  css: ["css", "scss"],
  html: ["html", "htm"],
  javascript: ["js", "cjs", "mjs", "jsx"],
  json: ["json"],
  python: ["py", "pyi"],
  tsx: ["tsx"],
  typescript: ["ts", "cts", "mts"],
  yaml: ["yml", "yaml"],
};
const LANGUAGE_NAMES = { cs: "csharp", js: "javascript", py: "python", ts: "typescript", yml: "yaml" };
const languageOf = (name) => LANGUAGE_NAMES[name.toLowerCase()] ?? name.toLowerCase();

// The keys ast-grep reads of a rule; every other key goes to its metadata.
const AST_GREP_KEYS = ["id", "language", "rule", "message", "note", "files", "ignores", "constraints", "utils", "transform"];

const isText = (value) => typeof value === "string" && value.trim() !== "";

/**
 * The rules of `tree`, as its RULES_FILE holds them; none when it holds no such file. Throws
 * CannotRun, naming the rule, when the file is no JSON or a rule lacks a key it needs.
 */
export function rulesOf(tree) {
  const text = textAt(tree, RULES_FILE);
  if (text === null) return [];
  let rules;
  try {
    ({ rules } = JSON.parse(text));
  } catch (error) {
    throw new CannotRun(`${RULES_FILE} is no JSON: ${error.message}`);
  }
  if (!Array.isArray(rules)) throw new CannotRun(`${RULES_FILE} holds no { "rules": [<rule>, ...] }`);
  const ids = new Set();
  for (const [at, rule] of rules.entries()) {
    const named = `${RULES_FILE} rule ${at + 1}${isText(rule?.id) ? ` (${rule.id})` : ""}`;
    if (!isText(rule?.id) || !/^[a-z0-9][a-z0-9-]*$/.test(rule.id)) throw new CannotRun(`${named} has no id of lower case letters, digits and dashes`);
    if (ids.has(rule.id)) throw new CannotRun(`${named}: two rules share the id ${rule.id}`);
    ids.add(rule.id);
    if (!isText(rule.language) || !EXTENSIONS[languageOf(rule.language)]) throw new CannotRun(`${named}'s language is none of ${Object.keys(EXTENSIONS).join(", ")}`);
    if (typeof rule.rule !== "object" || rule.rule === null) throw new CannotRun(`${named} has no ast-grep rule object`);
    if (!isText(rule.message)) throw new CannotRun(`${named} has no message`);
    if (!isText(rule.target)) throw new CannotRun(`${named} names no Target architecture line (target)`);
    if (!Object.values(STATES).includes(rule.state)) throw new CannotRun(`${named}'s state is none of ${Object.values(STATES).join(", ")}`);
  }
  return rules;
}

/** The path of the ast-grep binary; throws CannotRun, naming the install command, when there is none. */
function astGrep() {
  const given = process.env.RETIRED_PATTERNS_AST_GREP;
  if (given === undefined) {
    try {
      installPins(HERE);
    } catch (error) {
      throw new CannotRun(`ast-grep is not installed: run ${INSTALL} (${error.message.trim()})`);
    }
  }
  const binary = given ?? join(HERE, "node_modules", ".bin", "ast-grep");
  if (!existsSync(binary)) throw new CannotRun(`ast-grep is not installed at ${binary}: run ${INSTALL}`);
  return binary;
}

/** `rules` as ast-grep's rule file: one YAML document each (JSON is YAML), its own keys as metadata. */
const astGrepRules = (rules) =>
  rules
    .map((rule) => {
      const own = Object.fromEntries(AST_GREP_KEYS.filter((key) => key in rule).map((key) => [key, rule[key]]));
      const metadata = Object.fromEntries(Object.entries(rule).filter(([key]) => !AST_GREP_KEYS.includes(key)));
      return JSON.stringify({ ...own, metadata });
    })
    .join("\n---\n");

/** A use's text in its id: its first line, its white space made one space, at most 100 characters. */
function idText(text) {
  const line = text.split("\n")[0].replace(/\s+/g, " ").trim();
  return line.length > 100 ? `${line.slice(0, 99)}…` : line;
}

/**
 * The uses of `rules` in `tree`, among `paths` when given, else among all its files: a Map from each
 * use's id to `{ value, rule, path }`, `value` its line in words. It writes the files to a temp folder
 * and runs ast-grep there once.
 */
export function usesIn(tree, rules, paths = null) {
  const uses = new Map();
  if (rules.length === 0) return uses;
  const binary = astGrep();
  const extensions = new Set(rules.flatMap((rule) => EXTENSIONS[languageOf(rule.language)]));
  const wanted = (path) => extensions.has(path.slice(path.lastIndexOf(".") + 1).toLowerCase()) && (paths === null || paths.has(path));
  const files = filesOf(tree).filter(({ path }) => wanted(path));
  if (files.length === 0) return uses;
  const dir = mkdtempSync(join(tmpdir(), "retired-patterns-"));
  try {
    const root = join(dir, "tree");
    blobsOf(
      files.map(({ sha }) => sha),
      tree.cwd,
    ).forEach((blob, at) => {
      const path = join(root, files[at].path);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, blob);
    });
    writeFileSync(join(dir, "rules.yml"), astGrepRules(rules));
    const ignoreNothing = ["hidden", "dot", "exclude", "global", "parent", "vcs"].flatMap((kind) => ["--no-ignore", kind]);
    const run = spawnSync(binary, ["scan", "--rule", join(dir, "rules.yml"), "--json=compact", ...ignoreNothing, "."], { cwd: root, encoding: "utf8", maxBuffer: 2 ** 30 });
    if (run.status !== 0) throw new CannotRun(`ast-grep scan failed: ${(run.stderr || run.error?.message || "").trim()}`);
    const byId = new Map(rules.map((rule) => [rule.id, rule]));
    const hits = JSON.parse(run.stdout).sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : a.range.byteOffset.start - b.range.byteOffset.start));
    for (const hit of hits) {
      const path = hit.file.replace(/^\.\//, "");
      const first = `${path}: ${hit.ruleId} \`${idText(hit.text)}\``;
      let id = first;
      for (let n = 2; uses.has(id); n++) id = `${first} (${n})`;
      uses.set(id, { value: `a use at line ${hit.range.start.line + 1}`, rule: byId.get(hit.ruleId), path });
    }
    return uses;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The paths that differ between `change` and `base`, two trees of one repo. */
function changedPaths(change, base) {
  const args = change.ref === null ? ["diff", "--cached", "--name-only", "--no-renames", "-z", base.ref] : ["diff", "--name-only", "--no-renames", "-z", base.ref, change.ref];
  return git(args, undefined, change.cwd).toString("utf8").split("\0").filter(Boolean);
}

/** Each use's value, the Map the Ratchet module judges (ratchet.mjs `judge`). */
const valuesOf = (uses) => new Map([...uses].map(([id, { value }]) => [id, value]));

/** The rule of the Ratchet module over `uses`, the change's uses, each with its rule. */
function ratchetRule(uses) {
  const ruleOf = (id) => uses.get(id).rule;
  return {
    name: NAME,
    fix: (id) => `${ruleOf(id).message}\nTarget architecture: ${ruleOf(id).target}`,
    onBase: () => "no such use",
    admits: (id) => (ruleOf(id).state === STATES.recordOnly ? `the rule ${ruleOf(id).id} is record-only, so the use goes to the helper record for its cold reader` : null),
  };
}

/** The Helper verdict line of the admitted use `id` of the record-only rule `ruleId`. */
export const helperVerdictLine = (ruleId, id) => `${HELPER_VERDICT_PREFIX}${JSON.stringify({ helper: ruleId, case: id, verdict: "hit" })}\n`;

/**
 * The rules that judge a change: the change's own, and each rule a merge-base has that the change
 * deletes. A rule refuses when the change or a merge-base says it refuses. So a change never frees
 * its own new use by moving its rule back to record-only, or by deleting it.
 */
function judgingRules(change, bases) {
  const rules = new Map(rulesOf(change).map((rule) => [rule.id, rule]));
  for (const rule of bases.flatMap(rulesOf)) {
    const own = rules.get(rule.id);
    if (!own) rules.set(rule.id, rule);
    else if (rule.state === STATES.refuses) rules.set(rule.id, { ...own, state: STATES.refuses });
  }
  return [...rules.values()];
}

/**
 * The check's judgment of `change` against `bases`, each the trees.mjs tree: `{ pass, out, refused }`.
 * The judging rules (judgingRules) read every tree, over the files that differ from a merge-base.
 */
export function retiredPatterns({ change, bases }) {
  astGrep();
  const rules = judgingRules(change, bases);
  const paths = bases.length === 0 ? null : new Set(bases.flatMap((base) => changedPaths(change, base)));
  const uses = usesIn(change, rules, paths);
  const baseUses = bases.map((base) => valuesOf(usesIn(base, rules, paths)));
  const { pass, lines, refused, admitted } = judge(ratchetRule(uses), { bases: baseUses, change: valuesOf(uses) });
  const verdicts = admitted.map(({ id }) => helperVerdictLine(uses.get(id).rule.id, id));
  const summary = pass
    ? `${NAME}: no new use of a refusing rule against ${against(bases)}, ${plural(rules.length, "rule")}${admitted.length ? `, ${plural(admitted.length, "use")} recorded` : ""}\n`
    : `${NAME}: ${plural(refused.length, "refusal")}\n`;
  return { pass, out: lines.map((line) => `${line}\n`).join("") + verdicts.join("") + summary, refused };
}

/**
 * The uses of the rules of `tree` on it (ratchet/ratchet.mjs `breaksOf`), for `ratchet report`: each
 * in its file, with no size. A tree with no rules has none and needs no ast-grep.
 */
export function breaksOn(tree) {
  const uses = usesIn(tree, rulesOf(tree));
  const rule = { ...ratchetRule(uses), kind: "exact", breaks: () => valuesOf(uses) };
  return breaksOf([rule], tree, (id) => ({ paths: [uses.get(id).path], bytes: 0 }));
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = ratchetMain(NAME, process.argv.slice(2), retiredPatterns);
