#!/usr/bin/env node
// Runs a Pre-push check's command and prints its Failing items (the PACMS umbrella's ADR
// 0320 decision 4: a check is judged by its failing items). It prints the command's output as it
// comes, and on a red, one Failing item line for each item that output or its TRX files name
// (readers.mjs). It exits with the command's exit code.
//
//   node "$CI_WORKFLOWS/failing-items/run.mjs" [--turbo] [--karma <folder>] [--trx <folder>] -- <command> [<argument>…]
//
//   --turbo           the command runs turbo: each line starts `<package>:<task>: `, and the line's
//                     paths are from that package's folder ("//" is the repo's root)
//   --karma <folder>  the command runs Karma for the project in <folder>, from the current folder
//   --trx <folder>    the command writes TRX files to <folder> (dotnet test --logger trx
//                     --results-directory <folder>)
//
// Without --turbo a line's paths are from the current folder. Each item's file is a path from the
// repo's root, the git top of the current folder. The command runs with no shell.

import { spawn, spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { failingItemLine, itemKey, outputReader, trxItems } from "./readers.mjs";

const USAGE = "usage: run.mjs [--turbo] [--karma <folder>] [--trx <folder>] -- <command> [<argument>…]";

/** The options and command of `argv`; throws on a wrong one. */
export function parseArguments(argv) {
  const end = argv.indexOf("--");
  if (end === -1 || end === argv.length - 1) throw new Error(USAGE);
  const options = { turbo: false, karma: null, trx: null, command: argv.slice(end + 1) };
  const flags = argv.slice(0, end);
  for (let at = 0; at < flags.length; at++) {
    if (flags[at] === "--turbo") options.turbo = true;
    else if ((flags[at] === "--karma" || flags[at] === "--trx") && at + 1 < flags.length) options[flags[at].slice(2)] = flags[++at];
    else throw new Error(USAGE);
  }
  return options;
}

/** The git top of `cwd`, or `cwd` outside a git repo. */
function repoRoot(cwd) {
  const top = spawnSync("git", ["rev-parse", "--show-toplevel"], { cwd, encoding: "utf8" });
  return top.status === 0 ? top.stdout.trim() : cwd;
}

/**
 * The folder of each workspace package under `root`, by its name: each package.json one or two
 * folders down, and "//", turbo's name for the root's tasks.
 */
export function packageFolders(root) {
  const folders = new Map([["//", root]]);
  const below = (dir) => readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory() && !entry.name.startsWith(".") && entry.name !== "node_modules").map((entry) => join(dir, entry.name));
  for (const dir of below(root).flatMap((one) => [one, ...below(one)])) {
    const file = join(dir, "package.json");
    if (!existsSync(file)) continue;
    const { name } = JSON.parse(readFileSync(file, "utf8"));
    if (typeof name === "string" && !folders.has(name)) folders.set(name, dir);
  }
  return folders;
}

/** `line` as turbo prints it: `{ base, text }`, the folder of its package and its text, or null. */
function turboLine(line, folders) {
  // A package's name holds no colon; a task's may (`test:component`).
  const match = /^([^\s:]+):\S*?:(?: (.*))?$/.exec(line);
  const base = match && folders.get(match[1]);
  return base ? { base, text: match[2] ?? "" } : null;
}

/**
 * The Failing items of a run: `lines`, its output's lines; `root`, the repo's root; `cwd`, the
 * folder it ran in; `turbo`, `karma` and `trx`, as the options give them. Each item comes once.
 */
export function itemsOfRun({ lines, root, cwd, turbo = false, karma = null, trx = null }) {
  const read = outputReader({ root, karma: karma === null ? null : relative(root, resolve(cwd, karma)) || "." });
  const folders = turbo ? packageFolders(root) : null;
  const found = lines.flatMap((line) => {
    const prefixed = folders && turboLine(line, folders);
    return prefixed ? read(prefixed.text, prefixed.base) : read(line, cwd);
  });
  if (trx !== null && existsSync(resolve(cwd, trx))) {
    const dir = resolve(cwd, trx);
    for (const name of readdirSync(dir).filter((one) => one.endsWith(".trx")).sort()) found.push(...trxItems(readFileSync(join(dir, name), "utf8"), root));
  }
  const seen = new Set();
  return found.filter((item) => !seen.has(itemKey(item)) && seen.add(itemKey(item)));
}

/** Runs `command` from `cwd`, its output passed on: `{ code, lines }`. */
function runPassingOn(command, cwd) {
  return new Promise((done) => {
    const child = spawn(command[0], command.slice(1), { cwd, stdio: ["inherit", "pipe", "pipe"] });
    const lines = [];
    const take = (stream, to) => {
      let rest = "";
      stream.setEncoding("utf8").on("data", (chunk) => {
        to.write(chunk);
        const parts = (rest + chunk).split("\n");
        rest = parts.pop();
        lines.push(...parts);
      });
      stream.on("end", () => rest && lines.push(rest));
    };
    take(child.stdout, process.stdout);
    take(child.stderr, process.stderr);
    child.on("error", (error) => {
      process.stderr.write(`failing-items: ${command[0]} could not run: ${error.message}\n`);
      done({ code: 127, lines });
    });
    child.on("close", (code) => done({ code: code ?? 1, lines }));
  });
}

async function main(argv) {
  let options;
  try {
    options = parseArguments(argv);
  } catch (error) {
    console.error(`failing-items: ${error.message}`);
    return 2;
  }
  const cwd = process.cwd();
  const { code, lines } = await runPassingOn(options.command, cwd);
  if (code === 0) return 0;
  for (const item of itemsOfRun({ ...options, lines, root: repoRoot(cwd), cwd })) process.stdout.write(`${failingItemLine(item)}\n`);
  return code;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
