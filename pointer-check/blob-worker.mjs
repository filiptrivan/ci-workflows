// The worker thread behind a tree's reads (tree.mjs): it owns the one `git cat-file --batch` process
// of a clone and answers each request for blobs, while the main thread waits on `signal`. The
// check is synchronous, and Node reads a child's pipe only asynchronously, so the process lives
// here, and the main thread stays synchronous.
//
// A request is `{ oids }`. The answer is `{ texts }`, one per oid: its text, or null for a blob
// over 8 MiB or a binary one, as scan.mjs `readText` reads a file. A failure answers `{ error }`.

import { spawn } from "node:child_process";
import { workerData } from "node:worker_threads";

const MAX_BYTES = 8 * 1024 * 1024;
const { clone, signal, port } = workerData;

const git = spawn("git", ["cat-file", "--batch"], { cwd: clone, stdio: ["pipe", "pipe", "pipe"] });
let chunks = [];
let length = 0;
// The size of the blob being read, plus its closing newline; undefined while a header is due.
let pending;
let request;
let stderr = "";

function answer(message) {
  request = undefined;
  port.postMessage(message);
  Atomics.store(signal, 0, 1);
  Atomics.notify(signal, 0);
}

function take(count) {
  const all = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, length);
  const out = all.subarray(0, count);
  const rest = all.subarray(count);
  chunks = rest.length > 0 ? [rest] : [];
  length = rest.length;
  return out;
}

function parse() {
  while (request) {
    if (pending === undefined) {
      if (chunks.length > 1) chunks = [Buffer.concat(chunks, length)];
      const newline = chunks[0]?.indexOf(10) ?? -1;
      if (newline === -1) return;
      const header = take(newline + 1).toString("utf8").trim();
      const [oid, type, size] = header.split(" ");
      if (type !== "blob") {
        answer({ error: `${oid} is no blob in ${clone} (${header})` });
        return;
      }
      pending = Number(size) + 1;
    }
    if (length < pending) return;
    const blob = take(pending).subarray(0, pending - 1);
    pending = undefined;
    request.texts.push(blob.length > MAX_BYTES || blob.includes(0) ? null : blob.toString("utf8"));
    if (request.texts.length === request.count) answer({ texts: request.texts });
  }
}

git.stdout.on("data", (chunk) => {
  chunks.push(chunk);
  length += chunk.length;
  parse();
});
git.stderr.on("data", (chunk) => {
  stderr += chunk;
});
git.on("error", (error) => {
  if (request) answer({ error: `git cat-file could not start in ${clone}: ${error.message}` });
});
git.on("close", (code) => {
  if (request) answer({ error: `git cat-file stopped in ${clone} (exit ${code}): ${stderr.trim()}` });
});

port.on("message", ({ oids }) => {
  request = { count: oids.length, texts: [] };
  if (oids.length === 0) answer({ texts: [] });
  else git.stdin.write(`${oids.join("\n")}\n`);
});
