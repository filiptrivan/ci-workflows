// A repo read at a commit of its clone, with no checkout: the tree mode of a Repo (repo.mjs). A
// caller checks pointers against origin's base branch of each repo, never a working tree.
//
// `git ls-tree` lists the files, with each entry's mode. File contents come from one
// `git cat-file --batch` process, which starts on the first read (blob-worker.mjs). The tree mode
// writes no scratch directory.

import { execFileSync, spawnSync } from "node:child_process";
import { posix } from "node:path";
import { MessageChannel, receiveMessageOnPort, Worker } from "node:worker_threads";
import { gitignoreMatcher } from "./gitignore.mjs";
import { SiblingTreeError } from "./sibling-tree.mjs";

const SYMLINK = "120000";
const BATCH_SIZE = 500;
// A request waits at most this long for its answer; a slower one is a git that hangs.
const WAIT_MS = 120_000;

export class Tree {
  // `ref`, a commit, a ref such as `origin/main`, or a tree. One the clone lacks throws a SiblingTreeError.
  constructor(clone, ref) {
    this.clone = clone;
    const found = spawnSync("git", ["rev-parse", "--verify", "--quiet", `${ref}^{tree}`], { cwd: clone, encoding: "utf8" });
    if (found.status !== 0) throw new SiblingTreeError(`${clone} holds no commit or tree ${ref}`);
    this.tree = found.stdout.trim();
    // By path: the blob of each file, and of each symlink, whose blob is its target.
    this.blobs = new Map();
    this.links = new Map();
    const out = execFileSync("git", ["ls-tree", "-r", "-z", "--full-tree", this.tree], {
      cwd: clone,
      encoding: "utf8",
      maxBuffer: 256 * 1024 * 1024,
    });
    for (const entry of out.split("\0")) {
      const tab = entry.indexOf("\t");
      if (tab === -1) continue;
      const [mode, type, oid] = entry.slice(0, tab).split(" ");
      const path = entry.slice(tab + 1);
      // A submodule (type commit) is no file of this repo, as a checkout's empty directory is not.
      if (type !== "blob") continue;
      (mode === SYMLINK ? this.links : this.blobs).set(path, oid);
    }
  }

  // The real files, and each symlink with its target, as Repo.listFiles gives a checkout's.
  list() {
    const links = [...this.links.keys()];
    const targets = this.readOids(links.map((link) => this.links.get(link)));
    return { files: [...this.blobs.keys()], links: links.map((link, i) => [link, targets[i] ?? ""]) };
  }

  // The text of the config file, read with no batch process, or undefined when the tree has none.
  config(path) {
    const oid = this.blobs.get(path);
    return oid === undefined ? undefined : execFileSync("git", ["cat-file", "blob", oid], { cwd: this.clone, encoding: "utf8" });
  }

  isSymlink(path) {
    return this.links.has(path);
  }

  // The text of each file of `paths`, as scan.mjs `readText` reads one: undefined for a path the
  // tree does not hold as a file, a binary file, or one over 8 MiB.
  readAll(paths) {
    const oids = paths.map((path) => this.blobs.get(path));
    const texts = this.readOids(oids.filter(Boolean));
    let next = 0;
    return oids.map((oid) => (oid === undefined ? undefined : (texts[next++] ?? undefined)));
  }

  // Whether each path of `candidates` is ignored by the tree's own `.gitignore` files.
  ignored(candidates) {
    if (!this.matcher) {
      const paths = [...this.blobs.keys()].filter((path) => posix.basename(path) === ".gitignore");
      const texts = this.readAll(paths);
      this.matcher = gitignoreMatcher(
        paths.map((path, i) => ({ dir: posix.dirname(path) === "." ? "" : posix.dirname(path), text: texts[i] ?? "" })),
      );
    }
    return new Set(candidates.filter(this.matcher));
  }

  readOids(oids) {
    const texts = [];
    for (let i = 0; i < oids.length; i += BATCH_SIZE) texts.push(...this.request(oids.slice(i, i + BATCH_SIZE)));
    return texts;
  }

  request(oids) {
    if (oids.length === 0) return [];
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
    if (Atomics.wait(this.signal, 0, 0, WAIT_MS) === "timed-out") {
      throw new SiblingTreeError(`git cat-file gave no answer in ${WAIT_MS / 1000} s in ${this.clone}`);
    }
    const message = receiveMessageOnPort(this.port)?.message;
    if (!message || message.error) throw new SiblingTreeError(message?.error ?? `git cat-file gave no answer in ${this.clone}`);
    return message.texts;
  }

  // Stops the batch process, if one started.
  close() {
    this.worker?.terminate();
    this.port?.close();
    this.worker = undefined;
  }
}
