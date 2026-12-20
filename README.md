# ci-workflows

Shared CI for our projects:

- the reusable **Claude review gate** (`.github/workflows/claude-gate.yml`), below;
- the reusable **pointer check** (`.github/workflows/pointer-check.yml`):
  [Pointer check](#pointer-check);
- the reusable **Size cap** (`.github/workflows/size-cap.yml`): [Size cap](#size-cap).
- the reusable **No new plans** (`.github/workflows/no-new-plans.yml`): [No new plans](#no-new-plans).
- the reusable **ADR numbers** (`.github/workflows/adr-numbers.yml`): [ADR numbers](#adr-numbers).
- the **No task lists** check (`no-task-lists/no-task-lists.mjs`): [No task lists](#no-task-lists).
- the **Mutation score** check (`mutation-score/mutation-score.mjs`): [Mutation score](#mutation-score).
- the reusable **Retired patterns** (`.github/workflows/retired-patterns.yml`): [Retired patterns](#retired-patterns).
- the **Failing items** reader (`failing-items/run.mjs`): a check's command, its red items printed (its header).

## What the gate does

Every PR gets a hardened Claude (Opus) review that posts inline comments + a summary and
sets a blocking **`claude-gate`** status check. Routine PRs merge with **no human review**;
changes to owner-reserved areas escalate to the repo owner. The gate re-reviews on every
push (suppressing nits on re-review) and **fails closed** (red) if anything goes wrong.

**Used by:** one private repo (2026-11-03), through a ~30-line caller. All the logic lives here, once.

## How the prompt is split (why one workflow fits every repo)

| Part | Where | Per-repo? |
|---|---|---|
| **Framework** — *how* to review (severity tags, nit cap, re-review suppression, verification bar, the `claude-verdict.json` protocol) | here, shared | no |
| **Spec** — *what* to review for (block class, owner-reserved, conventions, skip globs) | the caller's `review_spec` input | **yes** |

Adding a repo = write its `review_spec` + paste the caller boilerplate. You never touch the
shared logic.

---

## Runbook: add the gate to a new repo

### 1. Set the secret (one-time, per repo)
Personal-account repos have no org secrets, so each repo needs its own. From your terminal
(so the token isn't echoed anywhere):
```bash
gh secret set CLAUDE_CODE_OAUTH_TOKEN -R <owner>/<repo>
# paste the same token the other repos use
```

### 2. Add the caller — `.github/workflows/claude-review.yml`
```yaml
name: Claude Code Review
on:
  pull_request:
    types: [opened, synchronize, ready_for_review]
concurrency:
  group: claude-review-${{ github.event.pull_request.number }}
  cancel-in-progress: true
jobs:
  review:
    permissions:
      contents: read
      pull-requests: write
      issues: write
      checks: write
      id-token: write
      actions: read
    uses: filiptrivan/ci-workflows/.github/workflows/claude-gate.yml@main
    with:
      # same_repo_only: true   # PUBLIC repos only: skip fork PRs (they run without secrets)
      review_spec: |
        <one line on what the repo is>

        BLOCK CLASS (hard-block — high bar, objectively checkable):
        - <thing 1 that must never merge>
        - a committed secret/credential, or PII in a response/log.

        OWNER-RESERVED: <areas the owner must sign off on even if correct>.

        CONVENTIONS (advisory): <repo conventions; everything here is non-blocking>.

        SKIP: <generated/build output to ignore>.
    secrets:
      CLAUDE_CODE_OAUTH_TOKEN: ${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}
```

### 3. Write a good `review_spec`
- **BLOCK CLASS** → only **objectively-checkable, expensive-to-catch-later** things (a low-precision
  block class produces false-red gates that get ignored). Keep it to 2–4 items. "Security" in
  general is too fuzzy — name concrete patterns (e.g. *secret leaked via a client bundle*).
- **OWNER-RESERVED** → things the owner must approve *even when correct* (money, irreversible
  data/schema, cross-cutting patterns). These get the `awaiting-owner` label + an `@owner` ping.
- **CONVENTIONS** → advisory only; the gate comments but never blocks on these.
- **SKIP** → generated/vendored code so the reviewer doesn't waste turns or nitpick it.

### 4. Add `.github/CODEOWNERS`
Pin the owner-reserved paths to the owner so those PRs require their approval:
```
/path/to/owner-reserved-area/   @filiptrivan
```

### 5. Add the ruleset (enforcement)
Rulesets are free on public repos; private repos need GitHub Pro.
```bash
gh api -X POST repos/<owner>/<repo>/rulesets --input - <<'JSON'
{
  "name": "default branch — claude-gate + code owners",
  "target": "branch",
  "enforcement": "active",
  "conditions": { "ref_name": { "include": ["~DEFAULT_BRANCH"], "exclude": [] } },
  "rules": [
    { "type": "pull_request", "parameters": {
        "required_approving_review_count": 0,
        "dismiss_stale_reviews_on_push": true,
        "require_code_owner_review": true,
        "require_last_push_approval": false,
        "required_review_thread_resolution": false } },
    { "type": "required_status_checks", "parameters": {
        "strict_required_status_checks_policy": false,
        "required_status_checks": [ { "context": "claude-gate" } ] } },
    { "type": "non_fast_forward" },
    { "type": "deletion" }
  ],
  "bypass_actors": [ { "actor_id": 5, "actor_type": "RepositoryRole", "bypass_mode": "always" } ]
}
JSON
```
`required_approving_review_count: 0` = routine PRs need **zero** humans; `require_code_owner_review`
= owned-path PRs need the owner. The admin bypass lets the owner push/merge directly via
`gh pr merge --admin` (the override is explicit, not automatic).

### 6. Validate (it can't self-test)
The action **refuses to run on a PR that modifies its own workflow** (anti-token-exfiltration —
it requires the caller workflow to match the default branch). So the PR that *adds* the caller
always fails its own `claude-gate`. Therefore:
1. `gh pr merge <pr> --admin --rebase` the caller PR (workflow PRs always need `--admin`).
2. Open a throwaway PR that doesn't touch `.github/` → confirm `claude-gate` goes **green**.
3. Optional: a deliberately-blocking change → confirm **red** with a cited reason.

---

## Inputs

| input | required | default | meaning |
|---|---|---|---|
| `review_spec` | yes | — | the per-repo block class / owner-reserved / conventions / skip |
| `model` | no | `opus` | Claude model (`sonnet` if you hit the weekly cap) |
| `same_repo_only` | no | `false` | PUBLIC repos: skip fork PRs (no secrets on forks). Where every outside PR comes from a fork, the gate then reviews nothing: `stridon-presentational-websites` reviewed 0 PRs in 3.5 months and dropped its caller 2026-10-05 (its `.github/workflows/test.yml` tells why). |
| `owner_handle` | no | `filiptrivan` | GitHub handle @mentioned on owner-reserved escalation |
| `cross_repo` | no | `""` | Opt-in cross-repo contract check (prose): this repo's contract surface + which sibling to grep for consumer impact when the diff touches it. Empty = off. Findings → PR **summary only**. See [Cross-repo contract check](#cross-repo-contract-check-optional). |
| `cross_repo_private_sibling` | no | `""` | `owner/repo` of a PRIVATE sibling, checked out read-only via the `CROSS_REPO_DEPLOY_KEY` secret into `.cross-repo/<owner>/<repo>`. |
| `cross_repo_public_sibling` | no | `""` | `owner/repo` of a PUBLIC sibling, checked out (no key) into `.cross-repo/<owner>/<repo>`. |

Secrets: `CLAUDE_CODE_OAUTH_TOKEN` (required); `CROSS_REPO_DEPLOY_KEY` (optional — read-only SSH
deploy key for the private sibling, only when `cross_repo_private_sibling` is set). Both passed by
the caller from its own repo secrets.

---

## Cross-repo contract check (optional)

`cross_repo` lets the review read a **sibling** repo to catch contract breakage (e.g. a backend DTO
change that breaks the storefront consumer). The sibling is checked out read-only under
`.cross-repo/<owner>/<repo>`; the reviewer greps it **only when the diff touches the contract surface**
(prose in `cross_repo`), and posts findings in the PR **summary** (inline can't target another repo).

**Private sibling — set up a read-only deploy key (no GitHub App needed):**
```bash
# read-only keypair; PUBLIC key -> deploy key on the SIBLING, PRIVATE key -> secret in THIS repo:
ssh-keygen -t ed25519 -N "" -f /tmp/k -C "claude-gate cross-repo read"
gh repo deploy-key add /tmp/k.pub -R <owner>/<sibling> --title "claude-gate cross-repo read"   # read-only (no --allow-write)
gh secret set CROSS_REPO_DEPLOY_KEY -R <owner>/<this-repo> < /tmp/k
rm -f /tmp/k /tmp/k.pub
```
Then in the caller set `cross_repo` (prose), `cross_repo_private_sibling: <owner>/<sibling>`, and pass
`CROSS_REPO_DEPLOY_KEY` in `secrets:`. A **public** sibling needs no key — just set
`cross_repo_public_sibling`. Each key is scoped to exactly one repo, read-only; works cleanly when a
caller has a single private sibling (one deploy key in the job → no SSH-agent key ambiguity).

## Releasing changes (maintainers only)

**This repo is the root of trust** — a change here runs with *every* caller's token. It is
**solo-maintained by @filiptrivan**; write access is not granted to anyone else. Callers call
`@main`, so a push to `main` is the release: it ships every workflow here to every caller at once,
the pointer check's script included. The anti-footgun ruleset blocks force-push/deletion on `main`; intentional
history changes require disabling it first.

**`v1` is frozen** at 163c286, the last commit whose `pointer-check.yml` takes a `checker_ref`
input, and never moves again: it stays only for a caller not yet moved to
`@main`. A new caller calls `@main`.

### Gotchas when editing `claude-gate.yml`
- **Verdict transport:** the pinned `claude-code-action` build does **not** surface
  `--json-schema` structured output, so the verdict is written to `claude-verdict.json` (via the
  `Write` tool) and read back in the gate step. Don't "simplify" this to `--json-schema`.
- **jq `//` footgun:** never `jq '.blocking // true'` — jq's `//` treats `false` as empty, so a
  correct `false` flips to `true` and the gate never passes. Compare booleans explicitly.
- **Fail-closed is intentional:** a missing/unparseable verdict, an action error, or a flake all
  produce a red gate, never a silent green.

---

## Pointer check

Fails CI when prose names a file, a symbol, an ADR or a heading that resolves to nothing or to more
than one target, and, in a repo whose `.pointer-check.jsonc` names its teammates, when a resident
file (`CLAUDE.md`, `AGENTS.md`, `.claude/rules/*.md`) holds an issue number or a who-and-when note.
What counts as prose, as a pointer and as a history note, why the whole tree is scanned on every
run and the `.pointer-check.jsonc` schema: the header of `pointer-check/pointer-check.mjs`. The
paths that are always exempt: `pointer-check/exempt.mjs`. A file and a name together (prepare.mjs `runPrePushChecks`) only
print, marked "(report only)", until the repo's `.pointer-check.jsonc` sets
`"failFileAndNamePointers": true`: how they are judged is the header of
`pointer-check/file-and-name.mjs`.

Run it locally, from a repo checked out beside this one:

```bash
node ../ci-workflows/pointer-check/pointer-check.mjs                 # the whole tree; exit 1 on any failure
node ../ci-workflows/pointer-check/pointer-check.mjs docs/ README.md  # only report on these paths
node ../ci-workflows/pointer-check/pointer-check.mjs --report-only    # print, but exit 0
```

Add the caller, a job in an existing workflow:

```yaml
  pointers:
    uses: filiptrivan/ci-workflows/.github/workflows/pointer-check.yml@main
    with:
      report_only: true   # drop once the tree reports zero failures
```

Its tests: `node --test pointer-check/*.test.mjs`, run by `.github/workflows/test.yml`.

---

## Size cap

Fails a commit, or CI, when the change brings a new break of the Size cap: a hand-written file that
crosses 20,000 bytes (5,000 tokens, at bytes / 4), or a new exemption mark. It is the first rule of
the **Ratchet module** (`ratchet/`): the known breaks are read from the change's merge-base, so no
list of breaks lives in a repo. A file already over the cap on the merge-base passes, also when it
grows. What is judged and each mode: the header of `size-cap/size-cap.mjs`; the marks:
`size-cap/marks.mjs`. A file a script writes is exempt by a `linguist-generated` mark in the repo's
`.gitattributes`, and a new exemption line passes only when a script of the repo names the file
(`size-cap/marks.mjs`). A
`size-cap=<bytes>` mark there narrows a file's cap below 20,000 bytes, and a mark that widens a cap is
refused. The refusals name no repo's files; a repo's `.size-cap.json` can add, for each kind of file,
a line naming that repo's own guide.

Run it from a repo checked out beside this one:

```bash
node ../ci-workflows/size-cap/size-cap.mjs --staged            # the index against HEAD, as a pre-commit hook does
node ../ci-workflows/size-cap/size-cap.mjs --base origin/main  # HEAD against its merge-base with main
```

Add the caller, a job in a workflow that runs on push and pull request; it passes the pull
request's base, or the push's previous tip, as `--base`:

```yaml
  size-cap:
    uses: filiptrivan/ci-workflows/.github/workflows/size-cap.yml@main
```

This repo is judged too: by its `.githooks/pre-commit`, once `scripts/setup-hooks.sh` points git
there, and by the `size-cap` job of `.github/workflows/test.yml`. Its `size cap tests` job runs
every size cap test file, `node --test size-cap/*.test.mjs`.

## Consumer types

Writes a consumer's TypeScript types from an API's OpenAPI description with one pinned
openapi-typescript, and runs the consumer's own type check on them. Each consumer declares itself in
`consumer-types.json` at its repo's root: its refs, its type-check command, and each types file with
its description, path and optional operation filter. The manifest's shape and each command: the
header of `consumer-types/consumer-types.mjs`. The module holds no consumer list; the caller names
each consumer's clone.

```bash
node ../ci-workflows/consumer-types/consumer-types.mjs check --provider <api clone> [--rev <rev>] <repo>=<dir>...
node ../ci-workflows/consumer-types/consumer-types.mjs refresh --provider <api clone> --sha <sha> <repo>=<dir>...
```

`check` exits 1 and prints each finding (repo, ref, file, line, field) when a consumer's type check
fails. `refresh` writes only the types files that changed, and the caller commits them.

Its tests: `node --test consumer-types/consumer-types.test.mjs`, run by `.github/workflows/test.yml`.

## Mutation score

Fails a commit, or a push, when a Test cleanup area's score in `mutation-scores/<area>.json` falls
below the stored reading of the Base branch. It is a measured rule of the **Ratchet module**
(`ratchet/readings.mjs`): only the Merge queue writes the reading. With no stored reading, as on a laptop
or in GitHub's CI, it passes and says so. When a fall passes, what a fall is, and each mode:
the header of `mutation-score/mutation-score.mjs`.

```bash
node ../ci-workflows/mutation-score/mutation-score.mjs --repo umbrella --staged --message-file "$1"  # a commit-msg hook
node ../ci-workflows/mutation-score/mutation-score.mjs --repo pa-cms --base origin/master            # a push
```

Its tests: `node --test mutation-score/*.test.mjs`.

## No new plans

Fails a commit, or CI, when the change brings a new plan under `docs/plans/`. It is a rule of the
**Ratchet module** (`ratchet/`): the known plans are read from the change's merge-base, so no list of
plans lives in a repo. Each mode and what a plan is: the header of `no-new-plans/no-new-plans.mjs`.

```bash
node ../ci-workflows/no-new-plans/no-new-plans.mjs --staged            # the index against HEAD, as a pre-commit hook does
node ../ci-workflows/no-new-plans/no-new-plans.mjs --base origin/main  # HEAD against its merge-base with main
```

Add the caller, a job in a workflow that runs on push and pull request; it passes the pull request's
base, or the push's previous tip, as `--base`:

```yaml
  no-new-plans:
    uses: filiptrivan/ci-workflows/.github/workflows/no-new-plans.yml@main
```

## ADR numbers

Fails a commit, or CI, when two files `docs/adr/NNNN-*.md` share one `NNNN`. It judges the whole
tree. Its calls: the header of `adr-numbers/adr-numbers.mjs`.

```bash
node ../ci-workflows/adr-numbers/adr-numbers.mjs --staged  # the index, as a pre-commit hook does
node ../ci-workflows/adr-numbers/adr-numbers.mjs           # HEAD's tree, as CI does
```

Add the caller, a job in a workflow that runs on a push to the base branch:

```yaml
  adr-numbers:
    uses: filiptrivan/ci-workflows/.github/workflows/adr-numbers.yml@main
```

## Retired patterns

Fails a push, or CI, when the change brings a new use of a Retired pattern whose rule refuses: a way of
building that the repo's Target architecture retires, found by an ast-grep rule in the repo's
`.retired-patterns.json` (umbrella ADR 0356 decision 10). It is a rule of the **Ratchet module**: the
merge-base holds the known uses. A new rule starts record-only: its new use passes and goes to the
helper record. A refusal prints the rule's Target architecture line. The rules file's form and each
mode: the header of `retired-patterns/retired-patterns.mjs`. It runs in the push lane and on a pull
request, never at a commit. It installs its pinned ast-grep on first use.

```bash
node ../ci-workflows/retired-patterns/retired-patterns.mjs --base origin/main  # HEAD against its merge-base with main
```

Add the caller, a job in a workflow that runs on pull request and by hand:

```yaml
  retired-patterns:
    uses: filiptrivan/ci-workflows/.github/workflows/retired-patterns.yml@main
```

## Ratchet report

Prints each rule of the **Ratchet module** with its breaks now, by repo, and its count at the end of
each week, and the gate's median time of each week against its 10 minutes (umbrella ADR 0317). A rule
whose breaks did not fall for two weeks, and a gate over 10 minutes for two weeks, are Friction
patterns for the Improvement session. No check fails a run on the gate's time. What it reads, and
its options: the header of `ratchet/report-cli.mjs`.

```bash
node ci-workflows/ratchet/report-cli.mjs          # from the umbrella: each repo's origin/HEAD, over 8 weeks
node ci-workflows/ratchet/report-cli.mjs --json   # the report as data, for the Improvement session
```

## No task lists

Fails a commit, or CI, when a repo holds a task list: a file named `todo*.md`, in any case, or a
TODO, FIXME or XXX comment. A task goes on the team's task board or in an issue. The word in a
sentence, a string or a heading passes. What it refuses and passes: the header of
`no-task-lists/no-task-lists.mjs`.

```bash
node ../ci-workflows/no-task-lists/no-task-lists.mjs --staged  # the files and lines the commit adds, as a pre-commit hook does
node ../ci-workflows/no-task-lists/no-task-lists.mjs           # every file name and line HEAD tracks
```

It judges the whole tree, so CI's call needs no base.

---

## Workflows on `ubuntu-slim`

A job here moves to `ubuntu-slim` only within slim's limits: the header of
`workflow-policy/slim-jobs.test.mjs`, run by `.github/workflows/test.yml`.

## No `ubuntu-latest`, no unversioned npm package, no Node version in a workflow

No job runs on `ubuntu-latest`, every package a job fetches from npm at run time
(`npm install -g`, `npx -y`) names a version, and every `actions/setup-node` step reads its Node
from a `.nvmrc`: the header of `workflow-policy/pins.test.mjs`, run by `.github/workflows/test.yml`.
Another repo runs the checker over its own workflows from a checkout of this one:

```yaml
      - uses: actions/checkout@v6
        with:
          repository: filiptrivan/ci-workflows
          ref: main
          path: ci-workflows
          persist-credentials: false
      - run: node ci-workflows/workflow-policy/pins.mjs --root .
```
