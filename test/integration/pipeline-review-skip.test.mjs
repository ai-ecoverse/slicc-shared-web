import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { evaluate, job, steps } from './pipeline-steps.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));
const text = readFileSync(join(root, '.github/workflows/pipeline.yml'), 'utf8');
const dirs = [];
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const decide = steps('plan').find((entry) => entry.id === 'review');
const final = steps('review').find((entry) => entry.env.REVIEW);
const repo = 'ai-ecoverse/slicc-kernel';
const listening =
  'on:\n  pull_request:\n    types: [opened, synchronize, reopened, ready_for_review]\n';
const bare = 'on:\n  pull_request:\n  merge_group:\n';

function plan({ caller = listening, ...env } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'slicc-review-skip-'));
  dirs.push(dir);
  if (caller !== null) {
    mkdirSync(join(dir, '.github/workflows'), { recursive: true });
    writeFileSync(join(dir, '.github/workflows/ci.yml'), caller);
  }
  const output = join(dir, 'output');
  const result = spawnSync('bash', ['-e', '-c', `: > "$GITHUB_OUTPUT"\n${decide.run}`], {
    cwd: dir,
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      GITHUB_OUTPUT: output,
      GITHUB_REPOSITORY: repo,
      EVENT: 'pull_request',
      BRANCH: 'feature/x',
      AUTHOR: 'someone',
      SENDER: 'someone',
      RENOVATE_GROUPS: '',
      RENOVATE_BOTS: '',
      SKIP_BRANCHES: 'probe/**',
      DRAFT: 'false',
      CALLER: `${repo}/.github/workflows/ci.yml@refs/pull/7/merge`,
      ...env,
    },
  });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const outputs = Object.fromEntries(
    readFileSync(output, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)])
  );
  return { ...result, outputs };
}

function gate(env, findings = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'slicc-review-skip-gate-'));
  dirs.push(dir);
  for (const [agent, verdict] of Object.entries(findings)) {
    mkdirSync(join(dir, `findings/findings-${agent}`), { recursive: true });
    writeFileSync(
      join(dir, `findings/findings-${agent}/findings.json`),
      JSON.stringify({ verdict })
    );
  }
  return spawnSync('bash', ['-e', '-c', final.run], {
    cwd: dir,
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      GITHUB_OUTPUT: join(dir, 'output'),
      EVENT: 'pull_request',
      REVIEW: 'true',
      SKIP: '',
      PLAN: 'success',
      BEDROCK: 'true',
      FORK: 'false',
      INTEGRATION: 'success',
      LINT: 'success',
      REVIEWERS: '["claude","codex"]',
      ...env,
    },
  });
}

const approved = { claude: 'approved', codex: 'approved' };
const probeLine =
  "no AI review for probe branches: probe/x matches review-skip-branches (probe/**), so it can't merge; open the change from another branch to get it reviewed";
const draftLine =
  'no AI review while the pull request is a draft: it runs when the pull request is marked ready for review';

test('review-skip-branches is a string input that defaults to probe/**, like flaky-quiet-branches', () => {
  assert.match(text, /\n {6}review-skip-branches:\n {8}type: string\n {8}default: probe\/\*\*\n/);
  assert.match(text, /\n {6}flaky-quiet-branches:\n {8}type: string\n {8}default: probe\/\*\*\n/);
  assert.equal(decide.env.SKIP_BRANCHES, '${{ inputs.review-skip-branches }}');
  assert.equal(decide.env.DRAFT, '${{ github.event.pull_request.draft }}');
  assert.equal(decide.env.CALLER, '${{ github.workflow_ref }}');
  assert.match(job('plan'), /\n {6}skip: \$\{\{ steps\.review\.outputs\.skip \}\}\n/);
  assert.equal(final.env.SKIP, '${{ needs.plan.outputs.skip }}');
});

test('a probe branch gets no review and says why', () => {
  for (const BRANCH of ['probe/x', 'probe/a/b']) {
    const result = plan({ BRANCH });
    assert.equal(result.outputs.review, 'false', BRANCH);
    assert.match(
      result.outputs.skip,
      new RegExp(
        `^no AI review for probe branches: ${BRANCH} matches review-skip-branches \\(probe/\\*\\*\\)`
      )
    );
  }
  assert.deepEqual(plan({ BRANCH: 'probe/x' }).outputs, { review: 'false', skip: probeLine });
  for (const BRANCH of ['probe', 'probex', 'feature/probe/x', 'main'])
    assert.deepEqual(plan({ BRANCH }).outputs, { review: 'true' }, BRANCH);
});

test('review-skip-branches takes several globs, one per line, and an empty one reviews every branch', () => {
  const SKIP_BRANCHES = '  spike/*\n\n tmp/**  \n';
  assert.equal(plan({ BRANCH: 'spike/a', SKIP_BRANCHES }).outputs.review, 'false');
  assert.match(plan({ BRANCH: 'tmp/a/b', SKIP_BRANCHES }).outputs.skip, /\(tmp\/\*\*\)/);
  assert.deepEqual(plan({ BRANCH: 'spike/a/b', SKIP_BRANCHES }).outputs, { review: 'true' });
  assert.deepEqual(plan({ BRANCH: 'probe/x', SKIP_BRANCHES }).outputs, { review: 'true' });
  assert.deepEqual(plan({ BRANCH: 'probe/x', SKIP_BRANCHES: '' }).outputs, { review: 'true' });
});

test('a draft gets no review when the caller runs on ready_for_review, and its ready run does', () => {
  assert.deepEqual(plan({ DRAFT: 'true' }).outputs, { review: 'false', skip: draftLine });
  const ready = plan({ DRAFT: 'false' });
  assert.deepEqual(ready.outputs, { review: 'true' });
  assert.equal(ready.stderr, '');
  assert.deepEqual(plan({ DRAFT: 'true', BRANCH: 'probe/x' }).outputs, {
    review: 'false',
    skip: probeLine,
  });
});

test("a draft is reviewed at once, with a warning, when the caller can't start a run on ready_for_review", () => {
  for (const caller of [bare, null]) {
    const result = plan({ DRAFT: 'true', caller });
    assert.deepEqual(result.outputs, { review: 'true' }, String(caller));
    assert.match(
      result.stderr,
      /^::warning title=Review::this draft gets its AI review now, since \.github\/workflows\/ci\.yml doesn't run on ready_for_review/
    );
  }
  const elsewhere = plan({
    DRAFT: 'true',
    CALLER: 'someone/else/.github/workflows/ci.yml@refs/heads/main',
  });
  assert.deepEqual(elsewhere.outputs, { review: 'true' });
  assert.match(elsewhere.stderr, /since the caller workflow doesn't run on ready_for_review/);
});

test('the merge queue and Renovate pull requests without a review are untouched', () => {
  assert.deepEqual(plan({ EVENT: 'merge_group', BRANCH: '' }).outputs, { review: 'false' });
  assert.deepEqual(plan({ EVENT: 'merge_group', BRANCH: '', DRAFT: '' }).outputs, {
    review: 'false',
  });
  const renovate = {
    BRANCH: 'renovate/vim',
    AUTHOR: 'renovate[bot]',
    SENDER: 'renovate[bot]',
    DRAFT: 'true',
  };
  assert.deepEqual(plan(renovate).outputs, { review: 'false' });
  assert.deepEqual(plan({ ...renovate, RENOVATE_GROUPS: 'vim' }).outputs, {
    review: 'false',
    skip: draftLine,
  });
});

test('the decision runs with pipefail, so a crash fails plan instead of leaving no decision', () => {
  assert.match(decide.raw, /\n {8}shell: bash\n {8}run: \|\n/);
});

test('the gate fails a skipped pull request with its reason, whatever else passed', () => {
  for (const SKIP of [probeLine, draftLine])
    for (const INTEGRATION of ['success', 'failure', 'skipped'])
      for (const findings of [{}, approved]) {
        const result = gate({ REVIEW: 'false', SKIP, INTEGRATION }, findings);
        assert.equal(result.status, 1, `${SKIP} ${INTEGRATION}`);
        assert.equal(result.stdout, `::error title=Review::${SKIP}\n`);
      }
  const lint = gate({ REVIEW: 'false', SKIP: probeLine, LINT: 'failure' });
  assert.equal(lint.status, 1);
  assert.match(lint.stdout, /the lint job ended with failure/);
});

test('the gate fails when plan decided nothing, instead of passing on integration', () => {
  for (const REVIEW of ['', 'maybe']) {
    const result = gate({ REVIEW, PLAN: 'failure' });
    assert.equal(result.status, 1, REVIEW);
    assert.equal(
      result.stdout,
      "::error title=Review::plan didn't decide whether this pull request gets a review (plan failure), so the change can't merge\n"
    );
  }
  assert.match(gate({ REVIEW: '', PLAN: '' }).stdout, /\(plan no result\)/);
});

test('the review job always runs on a pull request, so a skipped review is never a skipped, passing check', () => {
  const header = job('review').split('\n    steps:')[0];
  const condition = /\n {4}if: (.+)\n/.exec(header)[1];
  assert.doesNotMatch(condition, /outputs/);
  for (const skip of [probeLine, draftLine, ''])
    assert.equal(
      evaluate(condition, {
        github: { event_name: 'pull_request' },
        needs: { plan: { outputs: { review: 'false', skip } } },
      }),
      true
    );
  for (const name of ['context', 'reviewer', 'post']) {
    const own = /\n {4}if: (.+)\n/.exec(job(name).split('\n    steps:')[0])[1];
    assert.match(own, /needs\.plan\.outputs\.review == '{1,2}true'{1,2}/, name);
  }
});

test('a pull request passes review only with both approvals or as an unreviewed Renovate change, never by its branch or draft state', () => {
  const branches = ['feature/x', 'probe/x'];
  const passes = [];
  for (const BRANCH of branches)
    for (const DRAFT of ['true', 'false'])
      for (const caller of [listening, bare])
        for (const findings of [{}, approved, { claude: 'approved', codex: 'denied' }]) {
          const { outputs } = plan({ BRANCH, DRAFT, caller });
          const result = gate(
            { REVIEW: outputs.review, SKIP: outputs.skip ?? '' },
            outputs.review === 'true' ? findings : approved
          );
          const label = `${BRANCH} draft=${DRAFT} ${caller === bare ? 'bare' : 'ready_for_review'} ${JSON.stringify(findings)}`;
          if (result.status === 0) passes.push(label);
          if (BRANCH.startsWith('probe/')) assert.equal(result.status, 1, label);
          if (DRAFT === 'true' && caller === listening) assert.equal(result.status, 1, label);
        }
  assert.deepEqual(passes, [
    'feature/x draft=true bare {"claude":"approved","codex":"approved"}',
    'feature/x draft=false ready_for_review {"claude":"approved","codex":"approved"}',
    'feature/x draft=false bare {"claude":"approved","codex":"approved"}',
  ]);
});

test('a branch renamed to a probe cannot carry an unreviewed head into the merge queue', () => {
  const { outputs } = plan({ BRANCH: 'probe/renamed', DRAFT: 'false' });
  const onPr = gate({ REVIEW: outputs.review, SKIP: outputs.skip }, approved);
  assert.equal(onPr.status, 1);
  assert.match(onPr.stdout, /no AI review for probe branches: probe\/renamed/);
  const queue = plan({ EVENT: 'merge_group', BRANCH: '' });
  assert.deepEqual(queue.outputs, { review: 'false' });
  assert.equal(
    gate({ EVENT: 'merge_group', REVIEW: 'false' }).stdout,
    'merge queue: reviewed on the pull request\n'
  );
});

test('this repo runs on ready_for_review, and the README caller does too', () => {
  const types = '  pull_request:\n    types: [opened, synchronize, reopened, ready_for_review]\n';
  assert.ok(readFileSync(join(root, '.github/workflows/ci.yml'), 'utf8').includes(types));
  assert.ok(readFileSync(join(root, 'README.md'), 'utf8').includes(types));
});
