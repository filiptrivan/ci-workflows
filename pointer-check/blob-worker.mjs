// The worker thread behind a tree's reads (tree.mjs). It owns the one `git cat-file --batch`
// process of a clone, and answers each request for blobs. The main thread waits on `signal`
// meanwhile. The check is synchronous, and Node reads a child's pipe only asynchronously. So the
// process lives here, and the main thread stays synchronous.
//
// A request is `{ oids }`. The answer is `{ texts }`, one per oid: its text, or null for a large
// or binary blob, as scan.mjs `readText` reads a file. A failure answers `{ error }`, and so does
// each request after it, since the process's output is then out of step.

import { spawn } from "node:child_process";
import { workerData } from "node:worker_threads";
import { MAX_TEXT_BYTES } from "./scan.mjs";

const { clone, signal, port } = workerData;

const git = spawn("git", ["cat-file", "--batch"], { cwd: clone, stdio: ["pipe", "pipe", "pipe"] });
let chunks = [];
let length = 0;
// The size of the blob being read, plus its closing newline; undefined while a header is due.
let pending;
let request;
let failure;
let stderr = "";

function answer(message) {
  request = undefined;
  port.postMessage(message);
  Atomics.store(signal, 0, 1);
  Atomics.notify(signal, 0);
}

function fail(error) {
  failure ??= error;
  if (request) answer({ error: failure });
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
      if (type !== "blob") return fail(`${oid} is no blob in ${clone} (${header})`);
      pending = Number(size) + 1;
    }
    if (length < pending) return;
    const blob = take(pending).subarray(0, pending - 1);
    pending = undefined;
    request.texts.push(blob.length > MAX_TEXT_BYTES || blob.includes(0) ? null : blob.toString("utf8"));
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
git.on("error", (error) => fail(`git cat-file could not start in ${clone}: ${error.message}`));
git.on("close", (code) => fail(`git cat-file stopped in ${clone} (exit ${code}): ${stderr.trim()}`));
// A write after git stopped fails with EPIPE. The close above answers it.
git.stdin.on("error", () => {});

port.on("message", ({ oids }) => {
  request = { count: oids.length, texts: [] };
  if (failure) answer({ error: failure });
  else if (oids.length === 0) answer({ texts: [] });
  else git.stdin.write(`${oids.join("\n")}\n`);
});
