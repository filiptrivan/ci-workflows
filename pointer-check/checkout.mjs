// A repo read in its checkout: the files on disk, as a Repo (repo.mjs) reads them. Its tree-mode
// twin, which reads a commit of a clone, is tree.mjs. Both give a Repo the same methods.

import { execFileSync, spawnSync } from "node:child_process";
import { lstatSync, readlinkSync } from "node:fs";
import { join } from "node:path";
import { readText } from "./scan.mjs";
import { CONFIG } from "./tree.mjs";

export class Checkout {
  constructor(root) {
    this.root = root;
  }

  // Tracked plus untracked-and-unignored, so a file written this session can be pointed at before
  // it is staged; minus anything deleted from the working tree. The real files, and each symlink
  // with its target.
  list() {
    const out = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
      cwd: this.root,
      encoding: "utf8",
      maxBuffer: 256 * 1024 * 1024,
    });
    const files = [];
    const links = [];
    for (const file of new Set(out.split("\0").filter(Boolean))) {
      let stat;
      try {
        stat = lstatSync(join(this.root, file));
      } catch {
        continue;
      }
      if (stat.isSymbolicLink()) links.push([file, readlinkSync(join(this.root, file))]);
      else if (stat.isFile()) files.push(file);
    }
    return { files, links };
  }

  config() {
    return readText(join(this.root, CONFIG));
  }

  readAll(paths) {
    return paths.map((path) => readText(join(this.root, path)));
  }

  // True or false, or undefined when nothing is on disk at `path`.
  isSymlink(path) {
    try {
      return lstatSync(join(this.root, path)).isSymbolicLink();
    } catch {
      return undefined;
    }
  }

  // Git reads the rules in the checkout, `.git/info/exclude` included.
  ignored(candidates) {
    const run = spawnSync("git", ["check-ignore", "--no-index", "--stdin", "-z"], {
      cwd: this.root,
      input: `${candidates.join("\0")}\0`,
      encoding: "utf8",
    });
    return new Set(run.stdout.split("\0").filter(Boolean));
  }

  close() {}
}
