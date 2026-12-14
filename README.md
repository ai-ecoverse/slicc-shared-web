# slicc-shared-web

Configuration shared by SLICC's web repos ([slicc-bios](https://github.com/ai-ecoverse/slicc-bios), [slicc-kernel](https://github.com/ai-ecoverse/slicc-kernel), [slicc-spectrum](https://github.com/ai-ecoverse/slicc-spectrum), and whatever comes next), so a rule changes in one place. A repo gets its Renovate preset, linter, TypeScript base, git hooks, unit-test coverage, a whole CI and release pipeline, and a Chrome integration-test harness from this one package.

## What's in it

| File | What it is | How a repo uses it |
|---|---|---|
| `default.json` | The Renovate preset, [below](#renovate-preset) | `renovate.json`: `{ "extends": ["github>ai-ecoverse/slicc-shared-web"] }` |
| `.github/workflows/pipeline.yml` | The one reusable workflow: lint, staging deploy, sharded integration tests, a Claude and a Codex review, and release, [below](#pipeline) | `jobs: { ci: { uses: ai-ecoverse/slicc-shared-web/.github/workflows/pipeline.yml@vX.Y.Z, secrets: inherit } }` |
| `biome.json` | Formatter settings and slicc's strict linter (cognitive complexity ≤ 25, functions ≤ 150 lines, no unused code, no floating promises). Markdown and YAML are never formatted | `biome.json`: `{ "extends": ["@ai-ecoverse/slicc-shared-web/biome"] }` |
| `tsconfig.json` | TypeScript base for Node's type stripping | `tsconfig.json`: `{ "extends": "@ai-ecoverse/slicc-shared-web/tsconfig.json", "include": ["src/**/*.ts"] }` |
| `lefthook.yml` | Pre-commit hooks: Biome, typecheck, no comments, no unit tests in git, AGENTS.md, and diff coverage over [only the unit tests the change reaches](#which-unit-tests-a-commit-runs) | the [fail-closed snippet](#hooks-that-fail-closed), and `prepare`: `slicc-install-hooks` ([one hooks directory per worktree](#one-hooks-directory-per-worktree)) |
| `mcr.config.mjs` | Unit-test coverage for JS and TS in `src/` (or the `slicc.unitSources` directories), written to `coverage/unit/lcov.info`, every source file listed, tested or not | `test:unit`: `mcr -c node_modules/@ai-ecoverse/slicc-shared-web/mcr.config.mjs node --test 'test/unit/**/*.test.mjs'` |
| `bin/` | The checks and tools, [below](#tools-in-bin) | `lint`: `slicc-lint`, and the hooks above |
| `pnpmfile.mjs` | Exempts `@ai-ecoverse/*` from pnpm's minimum release age | as a [config dependency](https://pnpm.io/config-dependencies) in `pnpm-workspace.yaml`: `configDependencies: { '@ai-ecoverse/slicc-shared-web': X.Y.Z }` plus `pnpmfile: node_modules/.pnpm-config/@ai-ecoverse/slicc-shared-web/pnpmfile.mjs` |
| `harness/` | The CDP integration-test harness, [below](#integration-test-harness) | `import { launch } from '@ai-ecoverse/slicc-shared-web/harness'`, and `--test-global-setup=node_modules/@ai-ecoverse/slicc-shared-web/harness/global.mjs` |
| `testing/` | Git fixtures that pass the AI git wrapper: `initFixtureRepo`, `commit` and `commitAll` make throwaway repos that ignore global git config. Use them instead of `git add -A` or `--no-verify` in a test | `import { commitAll, initFixtureRepo } from '@ai-ecoverse/slicc-shared-web/testing'` |

## Install

Install it from npm (Node 24 or newer), and pin the reusable workflow to the matching `vX.Y.Z` tag:

```sh
npm install --save-dev --save-exact @ai-ecoverse/slicc-shared-web
```

Renovate keeps both current without the usual waiting period, within your major: it never offers a new major of the package or the workflow ref, so moving to one is a deliberate change.

Each repo provides a few scripts. The hooks need `test:unit`, which writes `coverage/unit/lcov.info`, and, in TypeScript repos, `typecheck`. The pipeline needs `lint` and `test`, and `@ai-ecoverse/slicc-cdp` as a devDependency for Chrome ([slicc-cdp](https://github.com/ai-ecoverse/slicc-cdp#install)). The diff-coverage hook runs `diff-cover` through `uvx`, so install [uv](https://docs.astral.sh/uv/) once.

### Renovate preset

`default.json` automerges, pins exactly, opens one PR per dependency, and waits 7 days after a release (14 for majors, 0 for vulnerability fixes and our own `@ai-ecoverse` packages and Go modules). It updates the certified pairs `slicc-kernel` + `wasi-pnpm` and `wasm-coreutils` + `wasm-procps` together, runs `go mod tidy` after Go updates, and follows jsDelivr pins in `src/` and [annotated pins in workflows](#versions-pinned-in-workflow-files). Majors of `semantic-release` and its plugins never automerge: adopt one by hand, regenerating the lockfile with `npm install --before=<7 days ago>` on Node 26.13+, and check the first release after merging.

### Tools in `bin/`

- `slicc-lint` runs every check, Biome and `typecheck`. Each step must print its own `<step>: PASS …` line or the run fails, so a check that silently stops early can't pass.
- `slicc-lint-suites` fails an integration test file with a top-level `await` below its first test, since node:test may run a top-level `after(() => chrome.close())` early. Await above the first test.
- `slicc-lint-comments`, `slicc-agents-md`, `slicc-no-unit-tests`, `slicc-diff-cover`, `slicc-unit-cover` and `slicc-install-hooks` run and install the hooks. `slicc-minidump`, `slicc-memory-peak`, `slicc-flaky` and `slicc-model` are covered with the [crash dumps](#crash-dumps), the [memory peak](#memory-peak) and the [pipeline](#pipeline).

## Pipeline

`.github/workflows/pipeline.yml` is a repo's whole CI and release. One caller workflow runs it on every event:

```yaml
name: CI

on:
  pull_request:
    types: [opened, synchronize, reopened, ready_for_review]
  merge_group:
  push:
    branches: [main]

permissions:
  contents: write
  actions: read
  issues: write
  pull-requests: write
  statuses: write
  id-token: write
  attestations: write

concurrency:
  group: ci-${{ github.event.pull_request.number || github.ref }}
  cancel-in-progress: ${{ github.event_name == 'pull_request' }}

jobs:
  ci:
    uses: ai-ecoverse/slicc-shared-web/.github/workflows/pipeline.yml@vX.Y.Z
    secrets: inherit
```

Superseded runs are cancelled on pull requests only, so a push to `main` never cancels a release. The group uses the pull request's number, because after a merge GitHub gives a late `pull_request` run `main` as its ref. `ready_for_review` starts the review of a former draft ([below](#which-pull-requests-get-a-review)). Renovate doesn't update this block.

Require two checks in a ruleset: `ci / integration` and `ci / review`. The `review / claude` and `review / codex` statuses are for reading, since the merge queue never gets them.

| Job | Pull request | Merge queue | `main` |
|---|---|---|---|
| `lint`: `npm ci`, then `lint` | ✓ | ✓ | ✓ |
| `plan`: shard split, known flakes, test pick, whether to review | ✓ | ✓ | ✓ |
| `deploy`: `deploy` in the `staging` environment, when set | ✓ | | |
| `test` (one per shard) and `integration`, a check to require | ✓ | ✓ | |
| `windows`: `windows-test` on `windows-latest`, when set | ✓ | ✓ | |
| `flaky`: files and closes `flaky-test` issues, with `flaky-retry` above 0 | ✓ | ✓ | |
| `context`, `reviewer` (Claude and Codex) and `post` | ✓ | | |
| `review`, the other check to require | ✓ | green when lint passed | |
| `release`: `semantic-release` | | | ✓ |
| `downloads`: the harness download cache | | | ✓ |
| `model`: the test model, and in `prune` mode the weekly prune | | ✓ | ✓ |

**Lint and plan** start together, and the deploy and tests wait only for `plan`. Lint still gates the change: `integration` and `review` fail unless lint passed. The light jobs (`plan`, `integration`, `review`, `post`, `context`, `flaky`) run on `light-runs-on`, GitHub-hosted `ubuntu-latest`; a private repo, billed for those minutes, sets `cloud-run-job`.

**Deploy** runs on pull requests only, with `id-token: write` for OIDC. The command writes `url=<staging URL>` to `$GITHUB_OUTPUT`, and the tests and reviewers get it as `STAGING_URL`, which is empty in the merge queue. Its outputs are public in a public repo, so they must carry no secret.

**Integration tests** install Chrome for Testing with `slicc-cdp install-browser`, then each shard runs its share of the `test-glob` files through the repo's `test` command. `plan` splits the files by their recent timings, and with `shard-target-minutes` also picks the shard count. Other files a `node --test` call runs, such as unit tests, run on shard 0. Extra node flags go in `node-options`, not `NODE_OPTIONS`. `integration` passes only when every shard passed, at least one test ran (unless `require-tests: false`), and every `test-glob` file ran on exactly one shard. Each shard uploads `coverage/`, `artifacts/` and `junit/` as `integration-<shard>`.

**Numbered secrets.** Steps that run caller code get no secret by default. Three inputs hand secrets to exactly one kind of step, through numbered slots the pipeline declares:

- `test-secrets`: the Integration tests step, through `PIPELINE_TEST_SECRET_1` to `_8`, on pull requests from a branch of the repo only;
- `deploy-secrets`: the deploy command, through `PIPELINE_DEPLOY_SECRET_1` to `_8`;
- `release-secrets`: semantic-release and `after-release`, through `PIPELINE_RELEASE_SECRET_1` to `_8`.

Each input lists up to 8 names, and the command gets slot *n* under the *n*th name, in upper case:

```yaml
    secrets:
      PIPELINE_TEST_SECRET_1: ${{ secrets.STAGING_API_KEY }}
      PIPELINE_DEPLOY_SECRET_1: ${{ secrets.DEPLOY_TOKEN }}
      PIPELINE_RELEASE_SECRET_1: ${{ secrets.SIGNING_KEY }}
      AWS_BEARER_TOKEN_BEDROCK: ${{ secrets.AWS_BEARER_TOKEN_BEDROCK }}
    with:
      test-secrets: STAGING_API_KEY
      deploy-secrets: DEPLOY_TOKEN
      release-secrets: SIGNING_KEY
```

An explicit `secrets:` map replaces `secrets: inherit`, so pass every secret the pipeline needs, the reviewers' `AWS_BEARER_TOKEN_BEDROCK` included. With `secrets: inherit`, store the values under the slot names. A secret in the `staging` or `release-environment` environment is stored there under its slot name too.

What the pipeline guarantees:

- No other step or job reads a slot, and no pipeline step writes a secret to `GITHUB_ENV`.
- A name must be a valid variable name, appear once, and not be one of the pipeline's own secrets or a name that changes the shell, the C library, Node, npm, git or the runner (`PATH`, `NODE_OPTIONS`, `LD_*`, `GITHUB_*`, `NPM_CONFIG_*`, …). That list is a floor, not a promise of safety. Errors refer to an unknown name by position, never print it.
- A bad list fails the step before its command runs. An empty slot warns in tests and deploy, and fails the release.
- Values are exported only right before the command. The runner masks them in the log, but `junit/`, `coverage/` and `artifacts/` are uploaded as they are, so a test must not write a secret there.

**Windows.** With `windows-test` set, a `windows` job runs on `windows-latest` after lint, on pull requests and in the merge queue: `npm ci`, then the command in PowerShell 7. Its token can only read and it gets no secrets. `integration` requires it, so no other check is needed.

```yaml
    with:
      windows-test: npm run test:windows
```

**Flaky tests.** With `flaky-retry` above 0, a shard reruns up to that many failing files once. A test that fails, then passes is a flip. A flip passes only when an open `flaky-test` issue already knows it from another commit, the file doesn't match `strict-tests`, and the pull request doesn't change it; every other flip stays red. The `flaky` job files one issue per flaky test and closes it after `flaky-close-after` clean merge-queue runs. It posts nothing token-shaped, nothing on `flaky-quiet-branches`, and nothing when a run would open more than 5 issues.

**Test model.** The pipeline learns from past runs which tests ever catch anything. `test-model` sets how far it goes: `build` (default) only learns, `select` also skips tests on pull requests, `prune` also opens a weekly pull request that removes test files, and `off` does nothing. The merge queue always runs every test.

- *Choosing tests.* In `select` and `prune` mode, a pull request skips each test older than `test-model-window` days with no real failure in that window, unless its file is changed or matches `test-model-always`, or the test is in the `test-model-sample` drawn for that commit. Changing a `test-model-full` file (dependency manifests and lockfiles) skips nothing.
- *Re-runs.* A re-run (a run attempt above 1, "Re-run failed jobs" included, which reuses `plan` and its pick) skips no test in the shards it runs. A repo in `select` or `prune` mode keeps its tests order-independent: each test sets up what it reads, or a `before()` hook does.
- *The weekly prune.* In `prune` mode, one weekly pull request from `slicc-model/prune` removes test files with no real failure in the window once their CI cost outweighs `test-model-value`. Files matching `strict-tests` or `test-model-always` stay. A maintainer closes and reopens it to start CI, and the repo must allow GitHub Actions to create pull requests.

Only `node --test` suites skip tests, with the harness from 3.2.0 on.

**Reviewer** runs [claude-code-action](https://github.com/anthropics/claude-code-action) and [codex-action](https://github.com/openai/codex-action) on the same prompt, whether the tests passed or not, on Amazon Bedrock with the org secret `AWS_BEARER_TOKEN_BEDROCK`. Org variables pick the region (`CERT_AWS_REGION`) and the models (`CERT_BEDROCK_MODEL`, `CODEX_BEDROCK_MODEL` and their `_FALLBACK_MODEL`s, used once when a run ends without a verdict). Transcripts are deleted, never uploaded; only structural fields reach the log. Each reviewer gets the head checkout, the base in `$RUNNER_TEMP/base`, the shards' and [caller's artifacts](#pipeline), the pull request's diff, comments and related issues, four headed Chrome instances (head and base, through the extension and through slicc-cli) loaded by `review-browser` with the [harness extension](#harness-extension), and `review-prompt`.

The prompt denies only for a confirmed problem users or operators are likely to hit: a security or secret exposure, data loss, a crash, a common-path regression, or a behaviour change without a test. A rare race or an existing risk gets a comment instead. After earlier rounds, a reviewer denies only for something new and at least as serious. Reviewers may attach screenshots, which `post` uploads to R2.

Each reviewer answers with `findings.json`:

```json
{
  "verdict": "approved",
  "summary": "…",
  "comments": [{ "path": "src/a.ts", "line": 12, "body": "…" }],
  "issues": [{ "repo": "ai-ecoverse/slicc-cdp", "title": "…", "body": "…", "security": false }]
}
```

**Post** is the only job that writes to GitHub. Per reviewer it sets the commit status `review / claude` or `review / codex`, keeps one summary comment, posts line comments, and opens issues (in another org repo with `SLICC_ISSUES_TOKEN`, else as a comment). Security findings stay in the review: `post` never files an issue whose `security` isn't `false`.

**Release** runs `semantic-release` on a push to `main`, after lint and without tests, since what reached `main` went through the merge queue. It uses `release-node-version` and retries transient git push and npm publish errors. npm trusted publishing names the caller's file (`ci.yml`) as `fledgling.workflow` in `package.json`. `after-release` runs after a new `v*` tag with `RELEASE_VERSION`. With `attest`, the release attests those files' build provenance, even when the publish failed after tagging, and attaches the Sigstore bundle to the GitHub release as `<file>.sigstore.json`.

**Artifacts the caller built.** A caller whose own jobs build what the tests or reviewers need names them in `artifacts`, a [download-artifact](https://github.com/actions/download-artifact) `pattern` such as `host-*`; the shards and `review-browser` find them in `SLICC_ARTIFACTS`.

**Review** passes when both reviewers approved. It fails without `AWS_BEARER_TOKEN_BEDROCK`, on a probe or a draft, when `plan` decided nothing, or when lint failed. A pull request that gets no review for another reason passes when `integration` did, and so does the merge queue when lint did.

**Commands and Go.** Commands run with `bash -eo pipefail -c`. Every job sets `GOPROXY` to `https://proxy.golang.org|direct`, so a failed proxy download falls back to the origin, still checked against `go.sum`; a `GOPROXY` variable replaces it.

Inputs that take globs or names take one per line.

| Input | Default | |
|---|---|---|
| `node-version` | `24` | every job but `release` |
| `release-node-version` | `>=26.13.0 <27` | `release` alone, since semantic-release 26 needs Node 26.13 or newer |
| `runs-on` | `cloud-run-job` | `lint`, `deploy`, the shards, the reviewers, `model`, `downloads`; `release` and forks get `ubuntu-latest` |
| `light-runs-on` | `ubuntu-latest` | the light jobs |
| `timeout-minutes` | `20` | `lint`, `plan`, `deploy`, each shard and `release` |
| `release-timeout-minutes` | `0` | above 0, `release` alone |
| `lint` | `npm run lint` | |
| `chrome` | stable | a Chrome for Testing version |
| `test` | `npm test` | on Xvfb when the runner has no display |
| `test-glob` | `test/integration/**/*.test.mjs` | |
| `shards` | `4` | |
| `shard-target-minutes` | `0` | above 0, test minutes per shard |
| `max-shards` | `20` | |
| `windows-test` | none | a `pwsh` command, then required by `integration` |
| `deploy` | none | |
| `deploy-secrets` | none | names for the [numbered secrets](#pipeline) |
| `test-secrets` | none | names for the numbered secrets |
| `review-browser` | `npm run --if-present review:browser` | gets `SLICC_REVIEW_SIDE`, `SLICC_REVIEW_LINK` and `SLICC_REVIEW_CDP` |
| `artifacts` | none | a pattern of this run's artifacts |
| `review-prompt` | none | |
| `review-timeout-minutes` | `60` | |
| `review-screenshots` | `30` | per reviewer |
| `review-renovate` | none | Renovate group slugs to review |
| `review-skip-branches` | `probe/**` | head branches that get no review and can't pass |
| `renovate-bots` | none | bots whose pushes count as Renovate's |
| `node-options` | none | node flags for the tests |
| `require-tests` | `true` | |
| `flaky-retry` | `0` | failing files a shard may rerun |
| `strict-tests` | `**/*guard*.test.*` and `**/*security*.test.*` | flips stay red, never pruned; still skippable on pull requests |
| `flaky-quiet-branches` | `probe/**` | flips never filed |
| `flaky-close-after` | `20` | clean merge-queue runs before a flake issue closes |
| `test-model` | `build` | `off`, `build`, `select` or `prune` |
| `test-model-sample` | `0.1` | share of skippable tests still run |
| `test-model-window` | `30` | days without a real failure |
| `test-model-value` | `7200` | CI seconds a caught failure is worth |
| `test-model-full` | dependency manifests and lockfiles | files whose change skips nothing |
| `test-model-always` | none | test files never skipped or removed |
| `release-environment` | none | |
| `after-release` | none | runs after a release, with `RELEASE_VERSION` |
| `release-secrets` | none | names for the numbered secrets |
| `attest` | none | files whose provenance the release attests |

| Secret | Used by |
|---|---|
| `AWS_BEARER_TOKEN_BEDROCK` (org secret) | both reviewers |
| `SLICC_ISSUES_TOKEN` | issues in other repos |
| `CLOUDFLARE_API_TOKEN` | `post`, for screenshots in R2 |
| `PIPELINE_TEST_SECRET_1` to `_8`, `PIPELINE_DEPLOY_SECRET_1` to `_8`, `PIPELINE_RELEASE_SECRET_1` to `_8` | the steps their inputs name |
| anything else | nothing: the pipeline reads only the secrets it declares |

Pull requests from forks are not supported: GitHub gives them no secrets, so `ci / review` stays red. A maintainer opens the change again from a branch in the repo.

The reviewers run the pull request's code (`npm ci`, `review-browser`) in the job that then hands the Bedrock token to the agents, so a pull request's code can read the token. That is accepted: a branch in the repo needs write access, and forks get no token. On the pool, Codex runs with codex-action's `unsafe` safety strategy, which relies on each job getting a fresh container that can reach no more than a GitHub-hosted runner can.

### Which pull requests get a review

Every pull request does, except these:

- **Renovate's**, opened by `renovate[bot]` from a `renovate/` branch, unless its group slug matches a glob in `review-renovate` (`*` reviews all). Otherwise only its integration tests hold it. A repo whose own bot pushes onto Renovate's branches lists it in `renovate-bots`.

  ```yaml
      with:
        review-renovate: |
          kernel-and-pnpm
          coreutils-and-procps
  ```

- **Probes**, whose head branch matches `review-skip-branches` (`probe/**`). `ci / review` fails for them, so a probe can never merge.
- **Drafts.** `ci / review` fails until the pull request is marked ready, which starts a new run with the review. That needs `ready_for_review` in the caller's `types`.

## Rules every repo follows

- No comments anywhere, and no `.md` files except README.md and AGENTS.md. The one exception is the `# renovate:` line [above a pinned version in a workflow](#versions-pinned-in-workflow-files).
- Agent guidance lives in AGENTS.md only, at most 1,000 characters per file, and there is no CLAUDE.md.
- Unit tests stay out of git, in a gitignored `test/unit/`. The pre-commit hook requires them to execute every staged line in `src/`. Integration tests are committed and run in CI.

## Versions pinned in workflow files

Renovate doesn't update a version written into a workflow's `env:`, a `with:` input or a `run:` line. The preset reads [Renovate's annotation](https://docs.renovatebot.com/modules/manager/regex/#advanced-capture) on the line above such a pin, in `.github/workflows/*.yml` and any `action.yml`:

```yaml
# renovate: datasource=<npm|github-releases|github-tags|go|docker|…> depName=<name> [packageName=…] [versioning=…] [extractVersion=…] [registryUrl=…]
```

The optional fields go in that order. The version is the first one on the next line, and compares as `semver-coerced` unless `versioning=` says otherwise:

```yaml
env:
  # renovate: datasource=github-releases depName=rhysd/actionlint extractVersion=^v(?<version>.+)$
  ACTIONLINT: 1.7.7
```

Put a version used more than once in `env:` once. Ordinary `uses:` refs need no annotation. Pin only where a fixed version is needed; to follow whatever is certified, resolve it at run time instead.

## Memory peak

`slicc-memory-peak` writes the job's memory peak and limit (from cgroups), `nproc` and the runner's name to the log and job summary, so a runner that later "lost communication" can be compared with good runs. It never fails the job. Add it as the last step:

```yaml
      - uses: ai-ecoverse/slicc-shared-web/.github/actions/memory-peak@<tag or sha>
        if: always()
```

## Hooks that fail closed

A commit in a checkout where `npm install` never ran must fail, not skip the hooks. A repo's `lefthook.yml`:

```yaml
assert_lefthook_installed: true
extends:
  - node_modules/@ai-ecoverse/slicc-shared-web/lefthook.yml
pre-commit:
  jobs:
    - name: shared hooks
      run: test -f node_modules/@ai-ecoverse/slicc-shared-web/lefthook.yml || { echo 'slicc-shared-web hooks missing, run npm install'; exit 1; }
```

With no lefthook anywhere, the git hook aborts. With lefthook but no `node_modules` here, the `shared hooks` job fails with `run npm install`, since lefthook would otherwise skip the missing `extends` file and pass.

## One hooks directory per worktree

By default every worktree shares `.git/hooks/`, so a commit runs with whichever worktree installed last. A repo rolls out per-worktree hooks in one PR: `package.json` gets

```json
"prepare": "slicc-install-hooks"
```

and the PR commits the `.githooks/` directory that the first `npm install` writes. It sets a relative `core.hooksPath` of `.githooks`, whose shims run each worktree's own hooks in its gitignored `node_modules/.git-hooks/`. So:

- removing or moving a worktree never breaks another;
- a worktree that never ran `npm install` fails every commit with `pre-commit: run npm install`;
- a hook type added to `lefthook.yml` later needs `npm install` again, and its new shim committed;
- don't unset `core.hooksPath` when `lefthook install` suggests it.

## Which unit tests a commit runs

The diff-coverage hook, `slicc-unit-cover`, runs only the unit tests that cover the staged change, then checks diff coverage on their lcov, so every staged line in the sources still has to run.

- **Sources** are `src/` by default. A repo lists others in `package.json`: `"slicc": { "unitSources": ["extension", "scripts"] }`.
- **Tests that run** are every `test/unit/**/*.test.*` file that is staged or whose static imports reach a staged file, followed by name through barrels. A test that also imports a module this tree doesn't have is skipped and named.
- **During a merge, cherry-pick or rebase**, only lines new against every side count.
- **No code staged** means no tests and no diff coverage. A staged source file missing from the lcov fails the hook.

The list reaches `test:unit` in `SLICC_UNIT_TESTS`, in batches of `SLICC_UNIT_BATCH` (60). `SLICC_UNIT_TIMEOUT` (60000 ms per test and file) and `SLICC_UNIT_BATCH_TIMEOUT` (600000 ms per batch) make a hanging test fail the hook instead of stalling it; `0` turns a bound off. To force a full run:

```sh
SLICC_UNIT_ALL=1 git commit
```

## Integration-test harness

`harness/` drives Chromium over raw CDP from `node --test`. It keeps every page and worker paused until coverage starts, gives each test its own browser context and an artifact directory (a screenshot per tab, every target's console), and merges coverage into `coverage/` at teardown.

```js
import { launch } from '@ai-ecoverse/slicc-shared-web/harness';

const chrome = await launch({
  roots: [['/dist/', 'dist/'], ['/', 'test/integration/page/']],
  isolated: true,
  coverage: ['/dist/'],
});
after(() => chrome.close());

test('boots', async (t) => {
  const page = await chrome.page(t);
  await page.goto('/');
  await page.until(() => document.title === 'ready');
});
```

Pin `monocart-coverage-reports` (2.13 or later) in `devDependencies`. The browser is `launch({ executable })`, `$CHROME_PATH`, slicc-cdp's `findBrowser()` ([finding a browser](https://github.com/ai-ecoverse/slicc-cdp#finding-a-browser)), or `playwright-core`, in that order; pin whichever optional peer you use. Every profile is a fresh throwaway in the temp directory.

**Headed or headless.** On CI (`CI` set) Chrome runs headed, each on its own Xvfb display on Linux, since headless behaves slightly differently; locally it runs headless. `SLICC_HEADLESS=1` or `0` overrides. WebGL2 works on Linux through SwiftShader. A repo launching its own Chrome matches this with `headlessByDefault`, `modeFlags` and `screenFor`.

| `launch` option | Meaning | Default |
|---|---|---|
| `roots` | `[urlPrefix, directory]` pairs to serve | `[['/', 'src/']]` |
| `aliases` | extra pairs that only map coverage to files | none |
| `isolated` | cross-origin isolate pages (COOP, COEP, CORP) | `false` |
| `coverage` | URL prefixes counted for coverage; `[]` collects nothing | `['/']` |
| `exits` | where a self-closing worker's coverage is taken | none |
| `intercept` | remote URL prefixes served from a disk cache | none |
| `extensions` | unpacked extensions to load (tests then share the default context) | none |
| `extension` | load the [harness extension](#harness-extension) | `true` |
| `headless` | run headless | `true` unless `CI` is set |
| `nice` | lower Chrome's CPU priority | `true` unless `CI` is set |
| `persistent` | use an on-disk profile (for large OPFS), cleared after each test | `false` |
| `name` | this browser's artifact subdirectory | none |
| `executable` | the Chromium binary | found |
| `args` | extra Chromium flags | none |
| `timeout` | `until` and `evaluate` limit, ms | `30000` |
| `stallAfter` | ms before an evaluation is probed for a stall | `30000` |
| `profile` | CPU-profile every target (`SLICC_PROFILE=1`) | `false` |
| `focused` | emulate focus, so background tabs stay visible | `false` |
| `realistic` | headed, throttled, no focus emulation, as a user runs it | `false` |

`chrome.page(t)` opens a tab with `goto`, `reload`, `evaluate`, `until`, `within`, `run` (for long jobs, failing on no progress), `press`, `type`, `insert`, `enter`, `init`, `expose`, `screenshot`, `tab`, `close`, `send` (raw CDP), `errors`, `responses` and `dir`. `chrome.requests`, `chrome.overrides` and `chrome.cdn` control the local server per test, and `serve(options)` starts that server on its own.

Every CDP call has a deadline, so a stuck page fails its test instead of hanging the run. A browser exit or renderer crash fails pending and later calls at once, with the end of Chrome's stderr, and the test keeps Chrome's minidump ([crash dumps](#crash-dumps)). An evaluation past `stallAfter` logs pending requests, a screenshot, each target's state and a 10 s trace in the test's artifacts.

`chrome.cdp` is the browser's own pipe: test-only, unguarded access that bypasses everything a product guard would do, and never for product code. It offers `send`, `on`, `waitEvent` and `events`, the client shape [slicc-browsers' guard runner](https://github.com/ai-ecoverse/slicc-browsers#running-them) takes as its unguarded observer.

## Harness extension

Real users run content-script extensions, which add a `chrome-extension://` isolated world to every frame, so every browser `launch()` starts carries one by default.

`harness/extension/` is an MV3 extension with no permissions, only a content script on `<all_urls>` that sets `data-slicc-harness-extension="<id>"` on `document.documentElement` (and, with `?slicc-extension-frame`, adds a hidden extension-origin `<iframe>`). Its id is always `ankmbodmgimjemnojmeddfcdlbocolob`, exported as `EXTENSION_ID`, with `EXTENSION_PATH`. `chrome.extension` is `{ id, path }`, or `null` when not loaded, and `launch()` fails if it doesn't load.

Opt out with `launch({ extension: false })` or `SLICC_HARNESS_EXTENSION=0`. Any value other than `0` or `1` is an error, so a typo never turns it off.

## Cleanup

`close()` asks Chrome to close, kills it after 10 s, removes its profile, and resolves with `{ pid, exited, code, signal, dirs, display }`, naming anything left behind. A failed `launch()` cleans up what it started. A test process that ends without `close()` still leaves nothing running: exit and signal handlers, and a watchdog even after `SIGKILL`, kill Chrome's process group. The first `launch()` in a process removes stale `slicc-harness-*` and `slicc-crashes-*` directories from `$TMPDIR`.

## Crash dumps

`launch` gives each browser its own crashpad directory and copies new dumps into the test's artifact directory after a crash; nothing else is uploaded. Chrome for Testing has no public symbols but keeps frame pointers, so `slicc-minidump <file.dmp>...` (a pinned, checksummed [`minidump-stackwalk`](https://github.com/rust-minidump/rust-minidump), cached in `~/.cache/slicc-minidump/`) prints readable `module + offset` stacks with crashpad's annotations. To read a dump from a CI run:

```sh
gh run download <run-id> -n integration-0 -D ci
npx slicc-minidump ci/artifacts/<suite>/<test>/*.dmp
```

Offsets compare only across dumps of the same `ver`.
