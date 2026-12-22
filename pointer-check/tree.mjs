// A repo read at a commit of its clone, with no checkout: the tree mode of a Repo (repo.mjs). A
// caller checks pointers against origin's base branch of each repo, never a working tree.
//
// `git ls-tree` lists the files, with each entry's mode and size. One `git show` at construction
// reads the config and each symlink's target. Every other file's contents come from one
// `git cat-file --batch` process. It starts on the first read (blob-worker.mjs). The tree mode
// writes no scratch directory.

import { execFileSync, spawnSync } from "node:child_process";
import { posix } from "node:path";
import { MessageChannel, receiveMessageOnPort, Worker } from "node:worker_threads";
import { gitignoreMatcher } from "./gitignore.mjs";
import { SiblingTreeError } from "./sibling-tree.mjs";

export const CONFIG = ".pointer-check.jsonc";
const SYMLINK = "120000";
const BATCH_SIZE = 500;
// Each git call's time limit when the caller gives none; a slower one is a git that hangs.
const TIMEOUT_MS = 120_000;

// A ref that the clone does not hold.
export class MissingRefError extends SiblingTreeError {}

export class Tree {
  // `ref`: a commit, a ref such as `origin/main`, or a tree. A ref the clone lacks throws a
  // MissingRefError. `label`, if given, opens the message of each error the Tree throws. So an
  // error at a later file read still names its source (`--sibling-tree pa-cms=<tree>`).
  // `timeout`: each git call's time limit in ms. A call past it throws, its error's code "ETIMEDOUT".
  constructor(clone, ref, { label, timeout = TIMEOUT_MS } = {}) {
    this.clone = clone;
    this.label = label;
    this.timeout = timeout;
    const found = spawnSync("git", ["rev-parse", "--verify", "--quiet", `${ref}^{tree}`], { cwd: clone, encoding: "utf8", timeout });
    if (found.error) throw this.gitError(found.error);
    if (found.status !== 0) throw new MissingRefError(this.labelled(`${clone} holds no commit or tree ${ref}`));
    this.oid = found.stdout.trim();
    // By path, `{ oid, size }`: each file, and each symlink, whose blob is its target.
    this.blobs = new Map();
    const links = new Map();
    const out = this.git(["ls-tree", "-r", "-l", "-z", "--full-tree", this.oid], { encoding: "utf8" });
    for (const entry of out.split("\0")) {
      const tab = entry.indexOf("\t");
      if (tab === -1) continue;
      const [mode, type, oid, size] = entry.slice(0, tab).split(/ +/);
      // A submodule (type commit) is no file of this repo, as a checkout's empty directory is not.
      if (type !== "blob") continue;
      (mode === SYMLINK ? links : this.blobs).set(entry.slice(tab + 1), { oid, size: Number(size) });
    }
    const config = this.blobs.get(CONFIG);
    const small = this.show([...links.values(), ...(config ? [config] : [])]);
    this.links = new Map([...links.keys()].map((link, i) => [link, small[i]]));
    this.configText = config ? small.at(-1) : undefined;
  }

  // The real files, and each symlink with its target, as Repo.listFiles gives a checkout's.
  list() {
    return { files: [...this.blobs.keys()], links: [...this.links] };
  }

  config() {
    return this.configText;
  }

  isSymlink(path) {
    return this.links.has(path);
  }

  // The text of each file of `paths`, as scan.mjs `readText` reads one. It is undefined for a path
  // the tree does not hold as a file, a binary file, or one over 8 MiB.
  readAll(paths) {
    const oids = paths.map((path) => this.blobs.get(path)?.oid);
    const texts = [];
    const wanted = oids.filter(Boolean);
    for (let i = 0; i < wanted.length; i += BATCH_SIZE) texts.push(...this.request(wanted.slice(i, i + BATCH_SIZE)));
    let next = 0;
    return oids.map((oid) => (oid === undefined ? undefined : (texts[next++] ?? undefined)));
  }

  // Whether each path of `candidates` is ignored by the tree's own `.gitignore` files.
  ignored(candidates) {
    if (!this.matcher) {
      const paths = [...this.blobs.keys()].filter((path) => posix.basename(path) === ".gitignore");
      const texts = this.readAll(paths);
      this.matcher = gitignoreMatcher(paths.map((path, i) => ({ path, text: texts[i] ?? "" })));
    }
    return new Set(candidates.filter(this.matcher));
  }

  // The text of each blob of `blobs` (each `{ oid, size }`), from one `git show`. It prints the
  // blobs back to back, so each one's size from `ls-tree -l` splits them.
  // A long list goes in a few calls, to stay under the command line's limit.
  show(blobs) {
    const texts = [];
    for (let i = 0; i < blobs.length; i += BATCH_SIZE) {
      const chunk = blobs.slice(i, i + BATCH_SIZE);
      const out = this.git(["show", ...chunk.map(({ oid }) => oid)]);
      let at = 0;
      for (const { size } of chunk) texts.push(out.subarray(at, (at += size)).toString("utf8"));
    }
    return texts;
  }

  // The output of git command `args` in the clone. A git that fails throws a SiblingTreeError.
  git(args, options = {}) {
    try {
      return execFileSync("git", args, { cwd: this.clone, maxBuffer: 256 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"], timeout: this.timeout, ...options });
    } catch (error) {
      throw this.gitError(error);
    }
  }

  // The SiblingTreeError of a git that failed with `error`. It keeps the error's code, so a git
  // past its time limit is still "ETIMEDOUT".
  gitError(error) {
    const message = this.labelled(`git could not read ${this.clone}: ${error.stderr?.toString().trim() || error.message}`);
    return Object.assign(new SiblingTreeError(message), { code: error.code });
  }

  labelled(message) {
    return this.label ? `${this.label}: ${message}` : message;
  }

  request(oids) {
    if (!this.worker) {
      const { port1, port2 } = new MessageChannel();
      this.port = port1;
      this.signal = new Int32Array(new SharedArrayBuffer(4));
      this.worker = new Worker(new URL("./blob-worker.mjs", import.meta.url), {
        workerData: { clone: this.clone, signal: this.signal, port: port2 },
        transferList: [port2],
      });
      // A run that forgets close() still exits.
      this.worker.unref();
    }
    Atomics.store(this.signal, 0, 0);
    this.port.postMessage({ oids });
    if (Atomics.wait(this.signal, 0, 0, this.timeout) === "timed-out") {
      // A late answer would be out of step with the next request, so the process stops.
      this.close();
      const message = this.labelled(`git cat-file gave no answer in ${this.timeout / 1000} s in ${this.clone}`);
      throw Object.assign(new SiblingTreeError(message), { code: "ETIMEDOUT" });
    }
    const message = receiveMessageOnPort(this.port)?.message;
    if (!message || message.error) {
      throw new SiblingTreeError(this.labelled(`git could not read ${this.clone}: ${message?.error ?? "git cat-file gave no answer"}`));
    }
    return message.texts;
  }

  // Stops the batch process, if one started.
  close() {
    this.worker?.terminate();
    this.port?.close();
    this.worker = undefined;
  }
}
