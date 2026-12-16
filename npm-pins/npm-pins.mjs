// A check's pinned npm tools: each check that needs one keeps its own package.json and
// package-lock.json in its folder, and installs them on first use, so no machine needs a provision
// step (the Consumer types module, consumer-types/; the Retired-pattern check, retired-patterns/).

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// How long a process waits for another's npm ci of the pins: one install took 2.7 s on the Factory
// box with npm's cache warm (2026-12-09), so 10 minutes leaves room for a cold cache.
const INSTALL_PATIENCE_MS = 10 * 60 * 1000;

/** The command that installs the pins of `folder` by hand. */
export const installCommand = (folder) => `npm ci --prefix ${folder} --ignore-scripts`;

/**
 * Installs the pins of `folder` with npm ci when its node_modules was not installed from its
 * package-lock.json. One process at a time installs. Throws when npm fails.
 */
export function installPins(folder) {
  const sha = createHash("sha256").update(readFileSync(join(folder, "package-lock.json"))).digest("hex");
  const stamp = join(folder, "node_modules", ".installed-lock");
  const installed = () => existsSync(stamp) && readFileSync(stamp, "utf8") === sha;
  if (installed()) return;
  const lock = join(folder, "install.lock");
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
    const npm = spawnSync("npm", ["ci", "--no-audit", "--no-fund", "--ignore-scripts"], { cwd: folder, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    if (npm.status !== 0) throw new Error(`npm ci failed in ${folder}: ${npm.stderr || npm.error?.message}`);
    writeFileSync(stamp, sha);
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}
