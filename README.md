# slicc-shared-web

![Sliccy, a felt ice-cream cone, bakes identical little houses in a waffle iron](https://raw.githubusercontent.com/ai-ecoverse/slicc-shared-web/main/docs/hero.webp)

Configuration shared by SLICC's web repos ([slicc-bios](https://github.com/ai-ecoverse/slicc-bios), [slicc-kernel](https://github.com/ai-ecoverse/slicc-kernel), [slicc-spectrum](https://github.com/ai-ecoverse/slicc-spectrum), and whatever comes next), so a rule changes in one place. One package gives a repo its Renovate preset, linter, TypeScript base, git hooks, unit-test coverage, its whole CI and release pipeline, and a Chrome integration-test harness.

## What's in it

| File | What it is | How a repo uses it |
|---|---|---|
| `default.json` | Renovate preset | `renovate.json`: `{ "extends": ["github>ai-ecoverse/slicc-shared-web"] }` |
| `.github/workflows/pipeline.yml` | The reusable CI and release workflow, [below](#pipeline) | a caller workflow, [below](#pipeline) |
| `biome.json` | Formatter and strict linter settings | `{ "extends": ["@ai-ecoverse/slicc-shared-web/biome"] }` |
| `tsconfig.json` | TypeScript base for Node's type stripping | `{ "extends": "@ai-ecoverse/slicc-shared-web/tsconfig.json", "include": ["src/**/*.ts"] }` |
| `lefthook.yml` | Pre-commit hooks: Biome, typecheck, no comments, no unit tests in git, AGENTS.md, diff coverage | the [fail-closed snippet](#hooks-that-fail-closed) and `"prepare": "slicc-install-hooks"` |
| `mcr.config.mjs` | Unit-test coverage, written to `coverage/unit/lcov.info` | `test:unit`: `mcr -c node_modules/@ai-ecoverse/slicc-shared-web/mcr.config.mjs node --test 'test/unit/**/*.test.mjs'` |
| `bin/` | `slicc-lint` (every check) and the other tools | `lint`: `slicc-lint` |
| `pnpmfile.mjs` | Lets pnpm install our own fresh `@ai-ecoverse/*` releases | a pnpm [config dependency](https://pnpm.io/config-dependencies) |
| `harness/` | The integration-test harness, [below](#integration-test-harness) | `import { launch } from '@ai-ecoverse/slicc-shared-web/harness'` |
| `testing/` | Git fixtures for tests (`initFixtureRepo`, `commit`, `commitAll`) that pass the AI git wrapper | `import { commitAll, initFixtureRepo } from '@ai-ecoverse/slicc-shared-web/testing'` |
| `unit/stub-import.mjs` | Runs a page's entry module in a unit test with every import stubbed, [below](#unit-testing-a-page-entry) | `import { stubImport } from '@ai-ecoverse/slicc-shared-web/stub-import'` |

## Install

You need Node 24 or newer. Install the package from npm, and pin the reusable workflow to the matching `vX.Y.Z` tag:

```sh
npm install --save-dev --save-exact @ai-ecoverse/slicc-shared-web
```

Renovate keeps both current without the usual waiting period, but never across a major, so moving to the next major is a deliberate change.

Each repo provides a few scripts. The hooks need `test:unit` and, in TypeScript repos, `typecheck`. The pipeline needs `lint` and `test`, and [slicc-cdp](https://github.com/ai-ecoverse/slicc-cdp#install) as a devDependency for Chrome. The diff-coverage hook runs through `uvx`, so install [uv](https://docs.astral.sh/uv/) once.

The Renovate preset automerges, pins exactly, and waits 7 days after a release (14 for majors). Vulnerability fixes and our own packages don't wait. Majors of `semantic-release` never automerge, so a repo adopts them by hand.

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

Only pull request runs cancel each other, so a push to `main` never cancels a release. In a ruleset, require `ci / integration` and `ci / review`.

What runs:

- **Lint** on every event. `integration` and `review` fail unless it passed.
- **Deploy** to the `staging` environment on pull requests, when `deploy` is set. The command writes `url=<staging URL>` to `$GITHUB_OUTPUT`, and the tests and reviewers get it as `STAGING_URL`.
- **Integration tests** on pull requests and in the merge queue. They run in Chrome for Testing, split across shards by past timings. A push to `main` caches each Chrome version, so later runs restore it instead of downloading it. `integration` passes only when every shard passed and at least one test ran.
- **Windows tests** with `windows-test`, on `windows-latest`, as a PowerShell command. `integration` then requires them too.
- **Reviews** on pull requests: Claude and Codex, on Amazon Bedrock, review the change against a shared bar (security, data loss, crashes, common-path regressions, behaviour changes without a test). `ci / review` passes when both approve, or every one `reviewers` names. See [which pull requests get a review](#which-pull-requests-get-a-review).
- **Release** on a push to `main`: `semantic-release`, after lint. npm trusted publishing names the caller's file (`ci.yml`) as `fledgling.workflow` in `package.json`. With `attest`, the release attests build provenance and attaches the Sigstore bundle to the GitHub release.

To run Windows tests:

```yaml
    with:
      windows-test: npm run test:windows
```

**Flaky tests.** With `flaky-retry` above 0, a shard reruns its failing files once. A test that fails, then passes only gets excused if an open `flaky-test` issue already knows it from another commit. The `flaky` job files and closes those issues. With `flaky-excuse-first`, the first flip is excused too, and still gets a `flaky-test` issue. Test files matching `strict-tests` (guard and security tests by default), and test files the pull request changes, are never excused.

**Test model.** The pipeline learns which tests ever catch anything. With `test-model: select`, a pull request skips tests with no real failure in `test-model-window` days, except a random `test-model-sample` and anything it changes. `prune` also opens a weekly pull request that removes such test files. The merge queue always runs every test. A re-run (a run attempt above 1, "Re-run failed jobs" included, which reuses its pick) skips no test in the shards it runs. A repo in `select` or `prune` mode keeps its tests order-independent.

**Secrets.** Steps that run your code get no secret unless you hand it over. `test-secrets`, `deploy-secrets` and `release-secrets` each list up to 8 names, and the step gets the numbered secret `PIPELINE_TEST_SECRET_<n>`, `PIPELINE_DEPLOY_SECRET_<n>` or `PIPELINE_RELEASE_SECRET_<n>` under the *n*th name:

```yaml
    secrets:
      PIPELINE_DEPLOY_SECRET_1: ${{ secrets.DEPLOY_TOKEN }}
      AWS_BEARER_TOKEN_BEDROCK: ${{ secrets.AWS_BEARER_TOKEN_BEDROCK }}
    with:
      deploy-secrets: DEPLOY_TOKEN
```

An explicit `secrets:` map replaces `secrets: inherit`, so it lists every secret the pipeline needs.

What you can rely on:

- The pipeline reads only the secrets it declares, and no other step or job reads a numbered secret.
- `test-secrets` apply only to pull requests from a branch of the repo, never forks.
- Names that would change the shell, Node, npm, git or the runner (`PATH`, `NODE_OPTIONS`, `GITHUB_*`, …) are refused.
- The log masks secret values, but `junit/`, `coverage/` and `artifacts/` are uploaded as they are, so a test must not write a secret there.
- Pull requests from forks are not supported: GitHub gives them no secrets, so `ci / review` stays red. Open the change again from a branch in the repo.
- The reviewers run the pull request's code (`install`, `review-browser`) in the job that then hands the Bedrock token to the agents, so a pull request's code can read the token. That is accepted: a branch in the repo needs write access, and forks get no token.
- Security findings from the reviewers stay in the review and are never filed as issues.

The inputs people set most:

| Input | Default | |
|---|---|---|
| `node-version` | `24` | every job but `release` |
| `release-node-version` | `>=26.13.0 <27` | `release` alone, since semantic-release 26 needs Node 26.13 or newer |
| `install` | `npm ci` | the command that installs dependencies, in every job that needs them; empty installs none, [below](#repos-without-npm) |
| `runs-on` | `cloud-run-job` | the heavy jobs; `light-runs-on` (`ubuntu-latest`) the quick ones |
| `test-glob` | `test/integration/**/*.test.mjs` | the files to split into shards |
| `shards` | `4` | or set `shard-target-minutes` to size them by time |
| `test-concurrency` | `1` | the `--test-concurrency` your `test` command passes, so the split plans each shard's wall time with that many files at a time, in the order Node sorts them |
| `test-solo` | none | globs, one per line, of files your `test` command runs alone after the others (for example in a second `node --test` at concurrency 1), so the split adds their whole time to their shard |
| `windows-test` | none | a `pwsh` command that `integration` then requires |
| `test-secrets`, `deploy-secrets`, `release-secrets` | none | names for the numbered secrets |
| `reviewers` | `claude, codex` | who reviews, one or both |
| `review-browsers` | `true` | whether the reviewers get four running browsers |
| `review-prompt` | none | added to the reviewers' shared prompt |
| `review-renovate` | none | Renovate groups that get a review |
| `flaky-retry` | `0` | failing files a shard may rerun |
| `flaky-excuse-first` | `false` | whether a test's first flip is excused too |
| `strict-tests` | guard and security tests | files whose flakes are never excused |
| `test-model` | `build` | `off`, `build` (learn only), `select` or `prune` |
| `test-model-sample` | `0.1` | share of skippable tests still run |
| `test-model-window` | `30` | days without a real failure before a test is skipped |
| `test-model-value` | `7200` | CI seconds a caught failure is worth, for the prune |
| `test-model-full` | lockfiles and manifests | files whose change skips nothing |
| `test-model-always` | none | test files never skipped or removed |

The rest, with types and defaults, are in the `workflow_call` block of [`pipeline.yml`](.github/workflows/pipeline.yml).

### Repos without npm

`install` names the command for another package manager, for example `npx --yes pnpm@12.30.1 install --frozen-lockfile`. Only `npm ci` uses setup-node's npm cache. The reviewers' base checkout runs the same command.

With `test: ''` no tests run, so set `require-tests: false` too. The shard then installs neither dependencies nor Chrome. A repo that has its own CI and only wants a review from Claude calls the pipeline like this:

```yaml
    with:
      install: ''
      lint: ''
      test: ''
      shards: 1
      require-tests: false
      test-model: 'off'
      reviewers: claude
      review-browsers: false
```

### Which pull requests get a review

Every pull request does, except:

- **Renovate's**, unless its group matches `review-renovate` (`*` reviews all). Only its tests hold it.
- **Probes**, whose branch matches `review-skip-branches` (`probe/**`). `ci / review` fails for them, so a probe can never merge.
- **Drafts.** `ci / review` fails until the pull request is marked ready, which starts a reviewed run. That needs `ready_for_review` in the caller's `types`, as above.

A push whose diff both reviewers already approved isn't reviewed again, so bringing a pull request up to date costs no review. The diff is the one from the merge base to the head, without `index` lines. The approval holds only for the same pipeline version and the same inputs, and for 30 days. `carry` copies both `review / <agent>` statuses to the new head, and `ci / review` passes once `integration` does. A change on the base branch that leaves the diff as it was isn't reviewed against the pull request. A re-run always reviews, and `review-unchanged: true` reviews every push.

## Rules every repo follows

- No comments anywhere, and no `.md` files except README.md and AGENTS.md. The one exception is a `# renovate:` line [above a pinned version](#versions-pinned-in-workflow-files).
- Agent guidance lives in AGENTS.md, at most 1,000 characters, and there is no CLAUDE.md.
- Unit tests stay out of git, in a gitignored `test/unit/`, and must run every staged line of source. Integration tests are committed and run in CI.

## Versions pinned in workflow files

Renovate doesn't see a version written into a workflow's `env:`, `with:` or `run:` line. Put [Renovate's annotation](https://docs.renovatebot.com/modules/manager/regex/#advanced-capture) on the line above it, and the preset keeps it current:

```yaml
env:
  # renovate: datasource=github-releases depName=rhysd/actionlint extractVersion=^v(?<version>.+)$
  ACTIONLINT: 1.7.7
```

## Hooks that fail closed

A commit in a checkout where `npm install` never ran must fail rather than skip the hooks. Use this `lefthook.yml`:

```yaml
assert_lefthook_installed: true
extends:
  - node_modules/@ai-ecoverse/slicc-shared-web/lefthook.yml
pre-commit:
  jobs:
    - name: shared hooks
      run: test -f node_modules/@ai-ecoverse/slicc-shared-web/lefthook.yml || { echo 'slicc-shared-web hooks missing, run npm install'; exit 1; }
```

## One hooks directory per worktree

Without this, every git worktree shares one `.git/hooks/`, and a commit runs whichever worktree's hooks were installed last. Add `"prepare": "slicc-install-hooks"` to `package.json` and commit the `.githooks/` directory the first `npm install` writes. Each worktree then runs its own hooks, and one that never ran `npm install` fails its commits with `pre-commit: run npm install`. Don't unset `core.hooksPath` when lefthook suggests it.

## Which unit tests a commit runs

The diff-coverage hook runs only the unit tests whose imports reach the staged files, then checks that every staged source line ran. Sources are `src/` unless `package.json` lists others in `"slicc": { "unitSources": [...] }`. A commit with no code staged runs no tests. To run everything:

```sh
SLICC_UNIT_ALL=1 git commit
```

## Unit-testing a page entry

A page's entry module, such as slicc-bios's `src/seed/os.js`, imports dozens of modules and starts the page from top-level code, so no unit test can import it as it is, and the diff-coverage hook can't cover a line changed there. `stubImport` imports it with every import replaced by a stub module. The stub module exports the names the entry takes from that module, read from its `import` statements. A test overrides only what it needs:

```js
import { stubImport } from '@ai-ecoverse/slicc-shared-web/stub-import';

const made = [];
await stubImport({
  entry: new URL('../../src/seed/os.js', import.meta.url),
  load: () => import('../../src/seed/os.js'),
  globals: { location: new URL('http://localhost:8080/os/') },
  modules: {
    './tabs.js': { claim: async () => ({ owner: false, next: new Promise(() => {}) }) },
    './updates.js': (real) => ({ ...real, createUpdates: (options) => made.push(options) }),
  },
  until: () => made.length > 0,
});
```

- `load` must be written out as an `import()` of the entry, so the hook sees that the test reaches it.
- `modules` maps each specifier, as the entry writes it, to an object of named exports. Use a function to wrap the real module instead.
- Any name left out is a stub: a function you can call, construct, read any property from, `await` (it gives itself back) and iterate (it yields nothing). As a string it is empty, and as a number it is 0. Browser globals (`document`, `localStorage`, `window` and the rest of `BROWSER_GLOBALS`) are stubs too, and `globals` sets more.
- Timers the entry starts don't keep the process alive.
- `stubImport` resolves once `until()` is true. It rejects if the entry throws or finishes first, or if the wait takes longer than `ms` (default 10 s). The globals come back when the entry finishes or `restore()` is called. Call it in `t.after` if the entry may never finish.
- A module runs once per process, so each entry can be imported once per test file.

## How long a test file may be

The pipeline schedules whole test files onto shards, so one long file sets the floor for a run's wall time. `slicc-lint` fails a `test/integration/*.test.mjs` with more lines than `package.json` allows:

```json
"slicc": {
  "suiteLines": {
    "limit": 500,
    "exceptions": { "chat.test.mjs": 2444 }
  }
}
```

Split a long file along its `describe` groups, with shared fixtures in a helper `.mjs`. `exceptions` is a ratchet for files not split yet: an excepted file may shrink but not grow past its number, and an exception for a file that fits the limit, or no longer exists, fails until it's dropped. Without `suiteLines`, a file may be any length.

## Integration-test harness

`harness/` drives Chrome over the DevTools protocol from `node --test`, with code coverage for pages and workers. Each test gets its own browser context and leaves `artifacts/<suite>/<test>/` behind, with a screenshot per tab and every target's console. A repo describes what to serve and launches the browser once per test file:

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

Run it with `--test-global-setup=node_modules/@ai-ecoverse/slicc-shared-web/harness/global.mjs`, which merges coverage into `coverage/`. Pin `monocart-coverage-reports` in `devDependencies`. The browser comes from `$CHROME_PATH`, or [slicc-cdp](https://github.com/ai-ecoverse/slicc-cdp#finding-a-browser)'s Chrome for Testing, or `playwright-core`. On CI Chrome runs headed, on a private Xvfb display on Linux; locally it runs headless. `SLICC_HEADLESS=1` or `0` overrides.

| `launch` option | Meaning | Default |
|---|---|---|
| `roots` | `[urlPrefix, directory]` pairs to serve | `[['/', 'src/']]` |
| `isolated` | make pages cross-origin isolated | `false` |
| `coverage` | URL prefixes counted for coverage; `[]` for none | `['/']` |
| `intercept` | remote URL prefixes served from a disk cache | none |
| `extensions` | unpacked extensions to load | none |
| `extension` | load the [harness extension](#harness-extension) | `true` |
| `persistent` | use an on-disk profile, cleared after each test | `false` |
| `timeout` | how long `until` and `evaluate` wait, in ms | `30000` |
| `profile` | record CPU profiles (`SLICC_PROFILE=1`) | `false` |

`chrome.page(t)` gives `goto`, `reload`, `evaluate`, `until`, `within`, `run` (for long jobs), `press`, `type`, `screenshot`, `tab`, `close` and `send` (raw CDP). Every call has a deadline, and a browser or renderer crash fails the test at once, so a stuck page never hangs the run.

`chrome.cdp` is the browser's raw pipe: test-only, unguarded access that bypasses everything a product guard would do, and never for product code. [slicc-browsers](https://github.com/ai-ecoverse/slicc-browsers#guard-vectors) uses it as the unguarded observer for its guard vectors.

## Harness extension

Real users run content-script extensions, such as password managers, and their extension worlds show up on every page. So every browser the harness starts carries a small extension of its own. It has no permissions, only a content script that marks the page with `data-slicc-harness-extension`, and its id is always `ankmbodmgimjemnojmeddfcdlbocolob` (`EXTENSION_ID`). Turn it off with `launch({ extension: false })` or `SLICC_HARNESS_EXTENSION=0`.

## Cleanup

`chrome.close()` stops Chrome, killing it if it doesn't stop within 10 s, and removes its profile. A test process that ends without it still leaves no Chrome running, even after `SIGKILL`. Old `slicc-harness-*` profiles in the temp directory are removed on the next launch.

## Crash dumps

When a renderer or the browser crashes, the test keeps Chrome's minidump in its artifact directory. Nothing is uploaded beyond the pipeline's own test artifacts. To read one from a CI run:

```sh
gh run download <run-id> -n integration-0 -D ci
npx slicc-minidump ci/artifacts/<suite>/<test>/*.dmp
```

## Memory peak

`slicc-memory-peak` writes the job's memory peak and limit, `nproc` and the runner's name to the job summary, so a runner that later "lost communication" can be compared with good runs. Add it as a workflow's last step:

```yaml
      - uses: ai-ecoverse/slicc-shared-web/.github/actions/memory-peak@<tag or sha>
        if: always()
```

## Development

```sh
npm install
npm run lint
npm test
```

`npm test` installs Chrome for Testing and runs the integration tests in [`test/integration/`](test/integration). They specify how the pipeline, hooks and harness behave, and CI runs them on every pull request through this repo's own [`ci.yml`](.github/workflows/ci.yml). A behaviour change comes with an integration test. When what users see or type changes, update this README.
