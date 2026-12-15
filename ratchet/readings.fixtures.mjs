// The builders of the stored readings' tests (readings.test.mjs, time-cap/time-cap.test.mjs): a
// scratch folder, and a reading stored in it as the Merge queue stores one (readings.mjs header).

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { readingPath } from "./readings.mjs";

/** A folder of test `t`, deleted after it. */
export const scratch = (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ratchet-readings-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

/** The reading of `commit` of `repo` stored in `dir`: an empty one, `reading`'s fields over it. */
export const store = (dir, repo, commit, reading) => {
  const path = readingPath(dir, repo, commit);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify({ repo, commit, measuredAt: "2026-12-11T10:00:00Z", source: "the Merge queue", tests: {}, files: {}, lanes: {}, laneRuns: {}, scores: {}, ...reading }));
};
