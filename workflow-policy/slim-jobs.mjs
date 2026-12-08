// The rule every `ubuntu-slim` job keeps, read as `workflows.mjs` reads a workflow (a comment saying
// why a job has no Docker never counts). Why the rule: `slim-jobs.test.mjs`'s header.

import { jobsOf, keysOf } from "./workflows.mjs";

const SLIM_TIMEOUT_MINUTES = 15;
const CAP = `slim terminates a job at ${SLIM_TIMEOUT_MINUTES} minutes, so it sets ${SLIM_TIMEOUT_MINUTES} or less`;

/**
 * What breaks the slim rule in `workflows` (`{ name, text }` each), one line per problem. A job
 * that names `ubuntu-slim` anywhere outside a comment is held to it, so one that reaches slim
 * through its matrix is too.
 */
export function slimJobProblems(workflows) {
  const problems = [];
  for (const { name, text } of workflows) {
    for (const job of jobsOf(text)) {
      if (!job.lines.some((line) => line.code.includes("ubuntu-slim"))) continue;
      const docker = job.lines.find((line) => /docker/i.test(line.code));
      if (docker) problems.push(`${name}: job \`${job.id}\` runs on ubuntu-slim but names docker (line ${docker.number}), which slim does not have`);
      const timeout = keysOf(job).find(({ key }) => key === "timeout-minutes");
      const minutes = timeout?.value.replace(/^(["'])(.*)\1$/, "$2");
      if (!timeout) problems.push(`${name}: job \`${job.id}\` runs on ubuntu-slim with no timeout-minutes; ${CAP}`);
      else if (!/^\d+$/.test(minutes) || Number(minutes) > SLIM_TIMEOUT_MINUTES) {
        problems.push(`${name}: job \`${job.id}\` runs on ubuntu-slim with timeout-minutes ${timeout.value}; ${CAP}`);
      }
    }
  }
  return problems;
}
