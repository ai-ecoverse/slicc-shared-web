import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { job, steps } from './pipeline-steps.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));
const text = readFileSync(join(root, '.github/workflows/pipeline.yml'), 'utf8');
const dirs = [];
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const step = steps('plan').find((entry) => entry.id === 'review');

function gate({ event = 'pull_request', ...rest } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'slicc-review-gate-'));
  dirs.push(dir);
  const output = join(dir, 'output');
  const result = spawnSync('bash', ['-e', '-c', `: > "$GITHUB_OUTPUT"\n${step.run}`], {
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      GITHUB_OUTPUT: output,
      EVENT: event,
      BRANCH: 'feature/x',
      AUTHOR: 'someone',
      SENDER: 'someone',
      RENOVATE_GROUPS: '',
      RENOVATE_BOTS: '',
      ...rest,
    },
  });
  const outputs = Object.fromEntries(
    readFileSync(output, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)])
  );
  return { ...result, outputs };
}

test('no label skips the bot review anywhere in the pipeline', () => {
  assert.doesNotMatch(text, /private-fix|reviewed privately|outputs\.private|PRIVATE/);
  assert.doesNotMatch(text, /labels\.\*\.name|\/labels\?/);
  assert.equal(step.env.LABELS, undefined);
  assert.equal(step.env.GH_TOKEN, undefined);
  assert.doesNotMatch(step.run, /fetch\(/);
});

test('plan reads only contents, actions and issues, and lint only contents', () => {
  const header = job('plan').split('\n    steps:')[0];
  assert.match(
    header,
    /\n {4}permissions:\n {6}contents: read\n {6}actions: read\n {6}issues: read$/
  );
  assert.match(job('lint').split('\n    steps:')[0], /\n {4}permissions:\n {6}contents: read$/);
});

test('every pull request outside Renovate is reviewed, whatever its labels', () => {
  const result = gate({ LABELS: JSON.stringify(['bug', 'private-fix']) });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(result.outputs, { review: 'true' });
  assert.equal(result.stdout, 'review=true\n');
});

test('the merge queue and Renovate pull requests keep their behaviour', () => {
  const queue = gate({ event: 'merge_group' });
  assert.equal(queue.status, 0, queue.stdout + queue.stderr);
  assert.deepEqual(queue.outputs, { review: 'false' });
  const renovate = { BRANCH: 'renovate/vim', AUTHOR: 'renovate[bot]', SENDER: 'renovate[bot]' };
  const skipped = gate(renovate);
  assert.equal(skipped.status, 0, skipped.stdout + skipped.stderr);
  assert.deepEqual(skipped.outputs, { review: 'false' });
  const grouped = gate({ ...renovate, RENOVATE_GROUPS: 'vim' });
  assert.equal(grouped.status, 0, grouped.stdout + grouped.stderr);
  assert.deepEqual(grouped.outputs, { review: 'true' });
});

const final = steps('review').find((entry) => entry.env.REVIEW);

function check(env) {
  return spawnSync('bash', ['-e', '-c', final.run], {
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      EVENT: 'pull_request',
      REVIEW: 'false',
      BEDROCK: 'true',
      FORK: 'false',
      INTEGRATION: 'success',
      LINT: 'success',
      REVIEWERS: '["claude","codex"]',
      ...env,
    },
  });
}

test('the final gate reads no private output', () => {
  assert.ok(final, 'no gate step reads REVIEW');
  assert.deepEqual(Object.keys(final.env).sort(), [
    'APPROVED_SHA',
    'BEDROCK',
    'EVENT',
    'FORK',
    'INTEGRATION',
    'LINT',
    'PLAN',
    'REVIEW',
    'REVIEWERS',
    'SKIP',
  ]);
  assert.equal(final.env.LINT, '${{ needs.lint.result }}');
});

test('the final gate passes a pull request without review on integration alone', () => {
  const plain = check({});
  assert.equal(plain.status, 0, plain.stdout);
  assert.equal(plain.stdout, 'no review for this pull request: integration success\n');
  for (const INTEGRATION of ['failure', 'cancelled', 'skipped', '']) {
    const failed = check({ INTEGRATION });
    assert.notEqual(failed.status, 0, INTEGRATION);
  }
});

test('the final gate passes the merge queue and needs findings on a reviewed pull request', () => {
  const queue = check({ EVENT: 'merge_group' });
  assert.equal(queue.status, 0);
  assert.equal(queue.stdout, 'merge queue: reviewed on the pull request\n');
  const missing = check({ REVIEW: 'true' });
  assert.notEqual(missing.status, 0);
  assert.equal(missing.stdout, 'claude: no findings\ncodex: no findings\n');
});

test('the final gate fails a pull request or a merge group unless lint succeeded, whatever the reviews say', () => {
  const header = job('review').split('\n    steps:')[0];
  assert.match(header, /\n {4}needs: \[plan, lint, integration, reviewer\]\n/);
  assert.match(
    header,
    /\n {4}if: \(github\.event_name == 'pull_request' \|\| github\.event_name == 'merge_group'\) && !cancelled\(\)\n/
  );
  for (const LINT of ['failure', 'cancelled', 'skipped', '']) {
    for (const extra of [{}, { EVENT: 'merge_group' }, { REVIEW: 'true' }]) {
      const failed = check({ LINT, ...extra });
      assert.equal(failed.status, 1, `${LINT} ${JSON.stringify(extra)}`);
      assert.equal(
        failed.stdout,
        `::error title=Review::the lint job ended with ${LINT || 'no result'}, so the change can't merge\n`
      );
    }
  }
  const passed = check({ EVENT: 'merge_group' });
  assert.equal(passed.status, 0, passed.stdout);
});

test('the reviewers wait for lint, so a change that fails lint costs no review', () => {
  const condition = /\n {4}if: (.+)\n/.exec(job('reviewer').split('\n    steps:')[0])?.[1] ?? '';
  assert.match(condition, /&& needs\.lint\.result == 'success' &&/);
  assert.match(job('reviewer'), /\n {4}needs: \[plan, lint, test, deploy, context\]\n/);
});

test('context, reviewer and post run only when plan says review', () => {
  for (const name of ['context', 'reviewer', 'post']) {
    const header = job(name).split('\n    steps:')[0];
    const needs = /\n {4}needs: (.+)\n/.exec(header)?.[1] ?? '';
    assert.match(needs, /^(plan|\[(?:.*, )?plan(?:, .*)?\])$/, name);
    const condition = /\n {4}if: (.+)\n/.exec(header)?.[1] ?? '';
    assert.match(condition, /needs\.plan\.outputs\.review == '{1,2}true'{1,2}/, name);
    assert.doesNotMatch(condition, /\|\|/, name);
  }
});

const promptPath = '${{ runner.temp }}/review/prompt.txt';
const reviewer = steps('reviewer');

test('claude and codex, first run and retry, all read the one rendered prompt', () => {
  const writers = reviewer.filter((entry) => entry.run?.includes('review/prompt.txt'));
  assert.deepEqual(
    writers.map((entry) => entry.name),
    ['Prompt']
  );
  const claude = reviewer.filter((entry) =>
    entry.uses?.startsWith('anthropics/claude-code-action@')
  );
  const codex = reviewer.filter((entry) => entry.uses?.startsWith('openai/codex-action@'));
  assert.deepEqual(
    claude.map((entry) => entry.id),
    ['claude', 'claude-retry']
  );
  assert.deepEqual(
    codex.map((entry) => entry.id),
    ['codex', 'codex-retry']
  );
  for (const entry of claude) {
    assert.equal(entry.with.prompt, `Follow the instructions in ${promptPath}.`, entry.id);
    assert.equal(entry.with.prompt_file, undefined, entry.id);
  }
  for (const entry of codex) {
    assert.equal(entry.with['prompt-file'], promptPath, entry.id);
    assert.equal(entry.with.prompt, undefined, entry.id);
  }
});
