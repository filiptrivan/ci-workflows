#!/usr/bin/env node
// The tests of a change, for a repo's hand-over check (the PACMS umbrella's ADR 0385 decision 3).
// A check runs it from ci-workflows ($CI_WORKFLOWS), so it reads no repo but its own and this one
// (ADR 0385 decision 14). Run it in the repo's checkout. It reads the change <rev>..HEAD.
//
//   node changed-tests.mjs dotnet --base <rev> <test project .csproj>…
//   node changed-tests.mjs node --base <rev> <pathspec>…
//
// `dotnet` prints one line for each test project that holds a class naming a type of a changed C#
// file. The line holds the project as given, a tab, and the VSTest filter of those classes. A
// changed test file names its own classes, so they run too.
// `node` prints each tracked test file of the pathspecs that the change reaches, one a line. A test
// file reaches the change when it is changed, or when its imports reach a changed file.
// Each prints nothing when no test reaches the change. A test that reads a file another way (a
// fixture's text, a script it spawns) is not found: the Merge queue still runs every test.
//
//   exit 0: the lines, or none; exit 2: a usage error

import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, posix, resolve } from "node:path";

const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
const nulSeparated = (text) => text.split("\0").filter(Boolean);

/** The paths that `base`..HEAD changes, from the git top of `dir`, of `pathspecs` (all when none), less the deleted with `deleted` false. */
const changedPaths = (dir, base, { deleted = true, pathspecs = [] } = {}) =>
  nulSeparated(git(dir, "diff", "-z", "--no-renames", "--name-only", ...(deleted ? [] : ["--diff-filter=d"]), base, "HEAD", "--", ...pathspecs));

// A C# declaration starts its line, after its modifiers, so a word "class" in a comment is none.
const MODIFIERS = String.raw`^[ \t]*(?:(?:public|internal|private|protected|static|sealed|abstract|partial|readonly|file|ref|unsafe|new)\s+)*`;
const TYPE = new RegExp(String.raw`${MODIFIERS}(?:class|record(?:\s+struct|\s+class)?|struct|interface|enum)\s+([A-Za-z_]\w*)`, "gm");
const CLASS = new RegExp(String.raw`${MODIFIERS}(?:class|record(?:\s+class)?)\s+([A-Za-z_]\w*)`, "gm");
const NAMESPACE = /^\s*namespace\s+([\w.]+)/m;

/** The names of the types the C# text `text` declares. */
export const typesDeclaredIn = (text) => [...new Set([...text.matchAll(TYPE)].map((match) => match[1]))];

/** Each `.cs` file under `dir`, outside `bin` and `obj`. */
const csFilesUnder = (dir) =>
  readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".cs"))
    .map((entry) => join(entry.parentPath, entry.name))
    .filter((path) => !/[/\\](?:bin|obj)[/\\]/.test(path.slice(dir.length)));

/**
 * The VSTest filter of the classes in the test project `project` (its `.csproj`) whose file names a
 * type of `types` as a whole word: `FullyQualifiedName~<namespace>.<class>` for each, joined with
 * `|`, sorted. It is null when no file names one.
 */
function filterOf(types, project) {
  if (!types.length) return null;
  const names = new RegExp(`\\b(?:${types.join("|")})\\b`);
  const classes = new Set();
  for (const file of csFilesUnder(dirname(project))) {
    const text = readFileSync(file, "utf8");
    if (!names.test(text)) continue;
    const namespace = NAMESPACE.exec(text)?.[1];
    for (const match of text.matchAll(CLASS)) classes.add(namespace ? `${namespace}.${match[1]}` : match[1]);
  }
  return classes.size ? [...classes].sort().map((name) => `FullyQualifiedName~${name}`).join("|") : null;
}

/** `dotnet`'s lines for the test projects `projects` (paths from `dir`). */
export function dotnetLines(dir, base, projects) {
  const top = git(dir, "rev-parse", "--show-toplevel").trim();
  const files = changedPaths(dir, base, { deleted: false, pathspecs: [":(top)*.cs"] }).map((path) => resolve(top, path)).filter(existsSync);
  const types = [...new Set(files.flatMap((file) => typesDeclaredIn(readFileSync(file, "utf8"))))];
  return projects.flatMap((project) => {
    const filter = filterOf(types, resolve(dir, project));
    return filter ? [`${project}\t${filter}`] : [];
  });
}

// A relative specifier in double or single quotes: an import's (`from "./x.mjs"`, `import("./x.mjs")`),
// or the file's that `new URL("./x.json", import.meta.url)` names.
const SPECIFIER = /(?:\bfrom\s+|\bimport\s*\(\s*)["'](\.\.?\/[^"']+)["']|\bnew URL\(\s*["'](\.\.?\/[^"']+)["']\s*,\s*import\.meta\.url\s*\)/g;

/** The files that the module `path` (from `top`) names by a relative path, each from `top`. */
function importsOf(top, path) {
  if (!/\.(?:mjs|js)$/.test(path)) return [];
  const code = readFileSync(join(top, path), "utf8")
    .split("\n")
    .filter((line) => !/^\s*(?:\/\/|\/\*|\*)/.test(line))
    .join("\n");
  return [...code.matchAll(SPECIFIER)].map(([, imported, named]) => posix.join(posix.dirname(path), imported ?? named)).filter((file) => existsSync(join(top, file)));
}

/** `node`'s lines for the test files the pathspecs `pathspecs` name, in the checkout at `dir`. */
export function nodeLines(dir, base, pathspecs) {
  const top = git(dir, "rev-parse", "--show-toplevel").trim();
  const importers = new Map();
  for (const path of nulSeparated(git(top, "ls-files", "-z", "--", "*.mjs", "*.js"))) {
    for (const imported of importsOf(top, path)) importers.set(imported, [...(importers.get(imported) ?? []), path]);
  }
  const reached = new Set();
  const visit = (path) => {
    if (reached.has(path)) return;
    reached.add(path);
    (importers.get(path) ?? []).forEach(visit);
  };
  changedPaths(top, base).forEach(visit);
  return nulSeparated(git(top, "ls-files", "-z", "--", ...pathspecs)).filter((path) => reached.has(path)).sort();
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [kind, flag, base, ...rest] = process.argv.slice(2);
  const lines = { dotnet: dotnetLines, node: nodeLines }[kind];
  if (!lines || flag !== "--base" || !base || !rest.length) {
    console.error("usage: changed-tests.mjs dotnet --base <rev> <test project .csproj>… | node --base <rev> <pathspec>…");
    process.exit(2);
  }
  for (const line of lines(process.cwd(), base, rest)) console.log(line);
}
