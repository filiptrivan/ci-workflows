#!/usr/bin/env node
// The Consumer types module: it writes a consumer's TypeScript types from an API's OpenAPI
// description, and runs the consumer's own type check on them. One module does it for every
// consumer, so all of them use one generator, openapi-typescript at the version package.json pins.
//
// Each consumer declares itself in `consumer-types.json` at its repo's root (MANIFEST):
//
//   {
//     "refs": ["production", "master"],          the refs check() reads, each as origin/<ref> when the
//                                                clone has it, else as <ref>
//     "typeCheck": "pnpm install && pnpm typecheck",   a shell command run at the checkout's root;
//                                                exit 0 is green
//     "types": [                                  each file of types the consumer keeps
//       { "description": "openapi/api.json",      the description's path in the API's repo
//         "path": "src/types/api.ts",             where its types go in the consumer
//         "filter": { "withExtension": "x-browser-callable" } }   optional, below
//     ]
//   }
//
// A filter keeps a part of the description's operations; components stay whole:
//   { "withExtension": "<x-name>" }       only the operations that carry that mark, truthy; refresh
//                                         leaves the file as it is when no operation carries it
//   { "withoutPathPrefix": "<prefix>" }   every path except those that start with the prefix
//
// The caller gives each consumer as `{ repo, dir, refs? }`: a name for the findings, the folder of a
// clone, and the refs to check. Without `refs`, the manifest in the clone's working tree names them.
// With `refs`, the module reads no working tree. The Merge queue's checks clones keep the working
// tree of the day they were made, and only their refs move (umbrella scripts/merge-queue/checks-run.mjs).
// This module holds no consumer list, no repo name and no secret; it fetches nothing, so the caller
// fetches each clone first.
//
//   node consumer-types.mjs check --provider <api clone> [--rev <rev>] <repo>=<dir>[@<ref>,<ref>...]...
//       reads each description a manifest names at <rev> (HEAD by default) of the API's clone, and
//       prints each finding; exit 1 on a finding
//   node consumer-types.mjs refresh --provider <api clone> --sha <sha> <repo>=<dir>...
//       writes each consumer's types from the descriptions at <sha> into its clone's working tree,
//       and prints each file it wrote; the caller commits them
//
// Exit 2 when it cannot run: a bad manifest, a ref or a description that is not there.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, normalize, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const HERE = dirname(fileURLToPath(import.meta.url));

/** The manifest's file name, at the root of each consumer's repo. */
export const MANIFEST = "consumer-types.json";

/** The three steps of a rename, which a red check prints under its findings. */
export const RENAME_RULE =
  "A rename takes three steps: add the new field or route, move each consumer onto it, then remove the old one. " +
  "The remove step lands only when this check is green.";

/** The folder of the pinned tools; node_modules/typescript/bin/tsc is the pinned tsc. */
export const PINS = HERE;

// How long a process waits for another's npm ci of the pins: one install took 2.7 s on the Factory
// box with npm's cache warm (2026-12-09), so 10 minutes leaves room for a cold cache.
const INSTALL_PATIENCE_MS = 10 * 60 * 1000;

/** Installs the pins with npm ci when node_modules was not installed from this package-lock.json. One process at a time installs. */
export function installPins() {
  const sha = createHash("sha256").update(readFileSync(join(HERE, "package-lock.json"))).digest("hex");
  const stamp = join(HERE, "node_modules", ".installed-lock");
  const installed = () => existsSync(stamp) && readFileSync(stamp, "utf8") === sha;
  if (installed()) return;
  const lock = join(HERE, "install.lock");
  const until = Date.now() + INSTALL_PATIENCE_MS;
  for (;;) {
    try {
      mkdirSync(lock);
      break;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      if (Date.now() > until) throw new Error(`${lock} is still held after ${INSTALL_PATIENCE_MS / 60000} minutes; remove it if no install runs`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
    }
  }
  try {
    if (installed()) return; // another process installed the pins while this one waited
    run("npm", ["ci", "--no-audit", "--no-fund", "--ignore-scripts"], HERE);
    writeFileSync(stamp, sha);
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}

/**
 * Type-checks each consumer at each of its refs against `descriptions` ({ [description path]: its
 * JSON text }), and returns each finding as { repo, ref, file, line, field, message }. A ref whose
 * manifest names none of the descriptions gets no check. A consumer given with `refs` gets no check
 * at a ref that holds no manifest. No findings means green.
 *
 * `field` is the first name the diagnostic quotes: the field of a TS2339 ("Property 'name' does not
 * exist"), the route of a removed path. In another kind of diagnostic it may be a type or a value,
 * and `message` holds the whole diagnostic.
 */
export async function check(descriptions, consumers) {
  const findings = [];
  for (const consumer of consumers) {
    const { repo, dir } = consumer;
    for (const { ref, rev, manifest } of manifestsAtRefs(consumer)) {
      const named = manifest.types.filter(({ description }) => Object.hasOwn(descriptions, description));
      if (named.length === 0) continue;
      const checkout = mkdtempSync(join(tmpdir(), "consumer-types-"));
      try {
        run("git", ["worktree", "add", "--detach", checkout, rev], dir);
        for (const types of named) {
          const text = await typesOf(descriptions[types.description], types);
          if (text !== null) writeTypes(checkout, types, text);
        }
        const result = spawn("sh", ["-c", manifest.typeCheck], checkout);
        if (result.status !== 0) findings.push(...findingsOf(`${result.stdout}\n${result.stderr}`, checkout).map((finding) => ({ repo, ref, ...finding })));
      } finally {
        spawn("git", ["worktree", "remove", "--force", checkout], dir);
        rmSync(checkout, { recursive: true, force: true });
        spawn("git", ["worktree", "prune"], dir);
      }
    }
  }
  return findings;
}

/**
 * Writes each consumer's types from the descriptions at `sha` of the API's clone `provider` into
 * the consumer's working tree, and returns each consumer whose types changed, as { repo, files }.
 * A file whose types already match is not written, nor one that typesOf makes no types for.
 */
export async function refresh(sha, consumers, { provider }) {
  const changed = [];
  for (const { repo, dir } of consumers) {
    const files = [];
    for (const types of readManifest(dir).types) {
      const text = await typesOf(run("git", ["show", `${sha}:${types.description}`], provider), types);
      const path = join(dir, types.path);
      if (text === null || (existsSync(path) && readFileSync(path, "utf8") === text)) continue;
      writeTypes(dir, types, text);
      files.push(types.path);
    }
    if (files.length > 0) changed.push({ repo, files });
  }
  return changed;
}

/**
 * Each ref of `consumer` (check's) as { ref, rev, manifest }: its commit, and the ref's own manifest,
 * since its types may lie elsewhere than the clone's. A ref with no manifest takes the working
 * tree's, unless the consumer names its refs; then the ref is left out.
 */
function manifestsAtRefs({ dir, refs }) {
  const clone = refs ? null : readManifest(dir);
  return (refs ?? clone.refs).flatMap((ref) => {
    const rev = revOf(dir, ref);
    const shown = spawn("git", ["show", `${rev}:${MANIFEST}`], dir);
    const manifest = shown.status === 0 ? parseManifest(shown.stdout, `${ref}:${MANIFEST}`) : clone;
    return manifest ? [{ ref, rev, manifest }] : [];
  });
}

/** Each description path a manifest of `consumers` names at one of its refs (check's), once. */
function namedDescriptions(consumers) {
  return [...new Set(consumers.flatMap((consumer) => manifestsAtRefs(consumer).flatMap(({ manifest }) => manifest.types.map(({ description }) => description))))];
}

/** Writes `text` to the types file of the manifest entry `types` in the checkout at `root`, its folder made first. */
function writeTypes(root, types, text) {
  const path = join(root, types.path);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

/** The manifest of the checkout at `dir`, checked. */
export function readManifest(dir) {
  const path = join(dir, MANIFEST);
  if (!existsSync(path)) throw new Error(`${path} is missing: each consumer declares itself in ${MANIFEST}`);
  return parseManifest(readFileSync(path, "utf8"), path);
}

/** The manifest of the JSON text `text`, checked; `where` names it in an error. */
function parseManifest(text, where) {
  const manifest = JSON.parse(text);
  const bad = (why) => new Error(`${where}: ${why}`);
  if (!Array.isArray(manifest.refs) || manifest.refs.length === 0 || !manifest.refs.every((ref) => typeof ref === "string" && ref))
    throw bad('"refs" is a list of one or more ref names');
  if (typeof manifest.typeCheck !== "string" || !manifest.typeCheck) throw bad('"typeCheck" is a shell command');
  if (!Array.isArray(manifest.types) || manifest.types.length === 0) throw bad('"types" is a list of one or more types files');
  for (const types of manifest.types) {
    if (typeof types.description !== "string" || typeof types.path !== "string") throw bad('each of "types" names its "description" and its "path"');
    if (isAbsolute(types.path) || normalize(types.path).startsWith(".."))
      throw bad(`"${types.path}" is not a path inside the repo`);
    const kinds = Object.keys(types.filter ?? {});
    if (types.filter !== undefined && (kinds.length !== 1 || !Object.hasOwn(FILTERS, kinds[0]) || typeof types.filter[kinds[0]] !== "string"))
      throw bad(`the filter of "${types.path}" is one of ${Object.keys(FILTERS).map((kind) => `{ "${kind}": "<text>" }`).join(", ")}`);
  }
  return manifest;
}

/** Each filter kind, to whether it keeps the operation `operation` of the path `path`, given the filter's text. */
const FILTERS = {
  withExtension: (mark) => (path, operation) => Boolean(operation?.[mark]),
  withoutPathPrefix: (prefix) => (path) => !path.startsWith(prefix),
};

// The operations of a path item; its other keys (parameters, summary, servers) are not operations.
const METHODS = ["get", "put", "post", "delete", "options", "head", "patch", "trace"];

/** The description `description` holding only the operations `filter` keeps. A path item left with no operation goes. */
function filtered(description, filter) {
  if (!filter) return description;
  const [[kind, text]] = Object.entries(filter);
  const keeps = FILTERS[kind](text);
  const paths = {};
  for (const [path, item] of Object.entries(description.paths ?? {})) {
    const kept = Object.fromEntries(Object.entries(item).filter(([key, operation]) => !METHODS.includes(key) || keeps(path, operation)));
    if (METHODS.some((method) => Object.hasOwn(kept, method))) paths[path] = kept;
  }
  return { ...description, paths };
}

/**
 * The types file of the description's JSON text `text` for the manifest entry `types`
 * ({ description: its path, filter }), by the pinned generator. Null when a `withExtension` filter
 * keeps no operation: the description carries no such mark, and types of no path would fail every
 * call the consumer makes through that file.
 */
export async function typesOf(text, types) {
  const kept = filtered(JSON.parse(text), types.filter);
  if (types.filter?.withExtension && Object.keys(kept.paths).length === 0) return null;
  installPins();
  const { default: openapiTS, astToString, COMMENT_HEADER } = await import("openapi-typescript");
  const ast = await openapiTS(kept);
  const filter = types.filter ? `, filter ${JSON.stringify(types.filter)}` : "";
  return `${COMMENT_HEADER}// Written by the Consumer types module from ${types.description}${filter}. Never edit it by hand:\n// the types follow the description that production runs.\n\n${astToString(ast)}`;
}

/** The commit of `ref` in the clone at `dir`: origin's when the clone has it, else the local one. */
function revOf(dir, ref) {
  for (const name of [`refs/remotes/origin/${ref}`, ref]) {
    const found = spawn("git", ["rev-parse", "--verify", "--quiet", `${name}^{commit}`], dir);
    if (found.status === 0) return found.stdout.trim();
  }
  throw new Error(`${dir} has no ref ${ref}, nor origin/${ref}`);
}

// One tsc diagnostic, `<file>(<line>,<column>): error TS<n>: <message>`, which a task runner may
// prefix with `<package>:<task>: ` (turbo).
const DIAGNOSTIC = /^(?:(\S+?):[\w:-]+: )?(\S.*?)\((\d+),(\d+)\): error (TS\d+): (.*)$/;
const PREFIXED_CONTINUATION = /^\S+?:[\w:-]+: (\s+\S.*)$/;
// The colour codes a tool prints.
const COLOUR = /\u001b\[[0-9;]*m/g;

/**
 * The findings in a type check's output `output`, run at `root`. A file is relative to `root`: a
 * path printed under a turbo prefix is resolved in that package's folder. A failed check that
 * printed no diagnostic is one finding of no file, holding the output's last lines.
 */
function findingsOf(output, root) {
  const lines = output.replace(COLOUR, "").split("\n");
  const findings = [];
  let last = null;
  for (const line of lines) {
    const match = DIAGNOSTIC.exec(line);
    if (match) {
      const [, pkg, file, row, , code, message] = match;
      last = { file: fileIn(root, pkg, file), line: Number(row), field: null, message: `${code}: ${message}` };
      findings.push(last);
      continue;
    }
    const continuation = PREFIXED_CONTINUATION.exec(line)?.[1] ?? (/^\s+\S/.test(line) ? line : null);
    if (last && continuation) last.message += `\n${continuation.trimEnd()}`;
    else last = null;
  }
  for (const finding of findings) finding.field = fieldOf(finding.message);
  if (findings.length > 0) return findings;
  return [{ file: null, line: null, field: null, message: lines.filter((line) => line.trim()).slice(-20).join("\n") }];
}

/** The field or route a diagnostic names: its first quoted name, as in `Property 'name' does not exist`. */
function fieldOf(message) {
  const quoted = /'([^']+)'/.exec(message)?.[1];
  return quoted === undefined ? null : quoted.replace(/^"(.*)"$/, "$1");
}

/** `file` relative to `root`: tsc prints it relative to where it ran, the package's folder under a turbo prefix. */
function fileIn(root, pkg, file) {
  const folder = pkg ? packageFolders(root).get(pkg) : undefined;
  const path = resolve(root, folder ?? "", file);
  return relative(root, path).split("\\").join("/");
}

const folders = new Map();
/** Each workspace package's name in the checkout at `root`, to its folder. */
function packageFolders(root) {
  if (!folders.has(root)) {
    const byName = new Map();
    const listed = spawn("git", ["ls-files", "-z", "--", "package.json", "**/package.json"], root);
    for (const path of (listed.stdout ?? "").split("\0").filter(Boolean)) {
      const name = JSON.parse(readFileSync(join(root, path), "utf8")).name;
      if (name) byName.set(name, dirname(path));
    }
    folders.set(root, byName);
  }
  return folders.get(root);
}

/** The result of `command` run at `cwd`: its status, stdout and stderr. A type check prints much, so the buffer is large. */
function spawn(command, args, cwd) {
  return spawnSync(command, args, { cwd, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
}

/** The stdout of `command` run at `cwd`; it throws with stderr when the command fails. */
function run(command, args, cwd) {
  const result = spawn(command, args, cwd);
  if (result.status !== 0) throw new Error(`${command} ${args.join(" ")} failed in ${cwd}: ${result.stderr || result.error?.message}`);
  return result.stdout;
}

/** The consumers named on the command line as `<repo>=<dir>`, or `<repo>=<dir>@<ref>,<ref>...` with their refs. */
function consumersOf(positionals) {
  return positionals.map((arg) => {
    const at = arg.indexOf("=");
    if (at <= 0) throw new Error(`"${arg}" is not <repo>=<dir>[@<ref>,<ref>...]`);
    const [dir, refs] = arg.slice(at + 1).split("@");
    const named = refs?.split(",").filter(Boolean);
    if (refs !== undefined && named.length === 0) throw new Error(`"${arg}" names no ref after its @`);
    return { repo: arg.slice(0, at), dir: resolve(dir), ...(named && { refs: named }) };
  });
}

async function main(argv) {
  const [command, ...rest] = argv;
  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: { provider: { type: "string" }, rev: { type: "string" }, sha: { type: "string" } },
  });
  if (!["check", "refresh"].includes(command) || !values.provider || positionals.length === 0 || (command === "refresh" && !values.sha)) {
    console.error("usage: consumer-types.mjs check --provider <dir> [--rev <rev>] <repo>=<dir>[@<ref>,<ref>...]...\n       consumer-types.mjs refresh --provider <dir> --sha <sha> <repo>=<dir>...");
    return 2;
  }
  const consumers = consumersOf(positionals);
  const provider = resolve(values.provider);
  if (command === "refresh") {
    for (const { repo, files } of await refresh(values.sha, consumers, { provider })) console.log(`${repo}: wrote ${files.join(", ")}`);
    return 0;
  }
  const rev = values.rev ?? "HEAD";
  const descriptions = Object.fromEntries(namedDescriptions(consumers).map((path) => [path, run("git", ["show", `${rev}:${path}`], provider)]));
  const findings = await check(descriptions, consumers);
  for (const { repo, ref, file, line, field, message } of findings) {
    console.log(`${repo} ${ref} ${file ?? "(no file)"}${line ? `:${line}` : ""}${field ? ` ${field}` : ""}\n  ${message.replaceAll("\n", "\n  ")}`);
  }
  if (findings.length === 0) return 0;
  console.log(`\n${RENAME_RULE}`);
  return 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error) => {
      console.error(`consumer-types: ${error.message}`);
      process.exit(2);
    },
  );
}
