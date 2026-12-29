import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { evaluate, job, steps } from './pipeline-steps.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));
const text = readFileSync(join(root, '.github/workflows/pipeline.yml'), 'utf8');

const header = (name) => job(name).split('\n    steps:')[0];
const needs = (name) => /\n {4}needs: (.+)\n/.exec(header(name))?.[1];
const condition = (name) => /\n {4}if: (.+)\n/.exec(header(name))?.[1];

test('deploy and the test shards wait for plan, not for lint', () => {
  assert.equal(needs('deploy'), 'plan');
  assert.equal(needs('test'), '[plan, deploy]');
  assert.match(condition('test'), /&& needs\.plan\.result == 'success' &&/);
  assert.doesNotMatch(job('test'), /needs\.lint/);
  assert.doesNotMatch(job('deploy'), /needs\.lint/);
  assert.equal(needs('plan'), undefined);
  assert.equal(needs('lint'), undefined);
  assert.doesNotMatch(text, /needs\.lint\.outputs/);
});

test('the test shards start whatever lint does, and only when plan succeeded', () => {
  const expression = condition('test');
  for (const event of ['pull_request', 'merge_group']) {
    for (const lint of ['success', 'failure', 'in_progress']) {
      const run = (plan, deploy) =>
        evaluate(expression, {
          github: { event_name: event },
          needs: { plan: { result: plan }, deploy: { result: deploy }, lint: { result: lint } },
        });
      assert.equal(run('success', 'success'), true);
      assert.equal(run('success', 'skipped'), true);
      assert.equal(run('success', 'failure'), false);
      assert.equal(run('failure', 'skipped'), false);
    }
  }
});

test('plan runs no pull request code: no npm ci, no caller command, so the token steps follow none', () => {
  const plan = steps('plan');
  assert.deepEqual(
    plan.map((step) => step.id ?? step.uses?.replace(/@.*/, '') ?? step.name),
    [
      'bedrock',
      'checkout',
      "Stop the timed-out checkout's git",
      'actions/checkout',
      'node',
      'actions/setup-node',
      'chrome',
      'shards',
      'slicc-model',
      'pick',
      'actions/upload-artifact',
      'split',
      'bots',
      'reviewers',
      'review',
      'unchanged',
      'flaky',
    ]
  );
  assert.doesNotMatch(job('plan'), /npm (ci|install|run|test)|cache: npm|inputs\.(lint|test) \}\}/);
  assert.deepEqual(
    steps('lint').map((step) => step.name ?? step.uses?.replace(/@.*/, '') ?? step.run),
    [
      'actions/checkout',
      "Stop the timed-out checkout's git",
      'actions/checkout',
      'actions/setup-node',
      'actions/setup-node',
      'Install',
      'Lint',
    ]
  );
});

function verdict(env) {
  const integration = job('integration');
  const lines = integration.split('\n');
  const start = lines.findIndex((line) => line.includes("node --input-type=module <<'EOF'"));
  const end = lines.findIndex((line, i) => i > start && /^ {10}EOF$/.test(line));
  const script = lines
    .slice(start, end + 1)
    .map((line) => line.slice(10))
    .join('\n');
  const dir = mkdtempSync(join(tmpdir(), 'plan-lint-gate-'));
  try {
    mkdirSync(join(dir, 'junit/junit-0'), { recursive: true });
    writeFileSync(
      join(dir, 'junit/junit-0/0.xml'),
      '<testsuites><testcase name="a" file="test/a.test.mjs" time="1"/></testsuites>'
    );
    writeFileSync(join(dir, 'junit/junit-0/0-1.files'), 'test/a.test.mjs\n');
    return spawnSync('bash', ['-eo', 'pipefail', '-c', script], {
      cwd: dir,
      encoding: 'utf8',
      env: {
        ...process.env,
        RESULT: 'success',
        WINDOWS: 'off',
        REQUIRE: 'true',
        FILES: JSON.stringify(['test/a.test.mjs']),
        VERDICT: '',
        ...env,
      },
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('integration fails unless lint succeeded, even when every test passed', () => {
  assert.equal(needs('integration'), '[plan, lint, test, windows]');
  assert.match(job('integration'), /\n {10}LINT: \$\{\{ needs\.lint\.result \}\}\n/);
  const passed = verdict({ LINT: 'success' });
  assert.equal(passed.status, 0, passed.stderr);
  assert.equal(
    passed.stdout,
    'integration: PASS 1 tests in 1 JUnit reports, 1 of 1 test-glob files on exactly one shard\n'
  );
  for (const LINT of ['failure', 'cancelled', 'skipped', '']) {
    const failed = verdict({ LINT });
    assert.equal(failed.status, 1, LINT);
    assert.equal(
      failed.stdout,
      `integration: FAIL the lint job ended with ${LINT} (1 tests in 1 JUnit reports, 1 of 1 test-glob files on exactly one shard)\n`
    );
  }
});

test('the light jobs run on light-runs-on, ubuntu-latest by default, and the shards stay on runs-on', () => {
  assert.match(text, /\n {6}light-runs-on:\n {8}type: string\n {8}default: ubuntu-latest\n/);
  for (const name of ['plan', 'integration', 'review', 'post', 'context', 'flaky'])
    assert.match(header(name), /\|\| inputs\.light-runs-on \}\}(\n|$)/, name);
  for (const name of ['lint', 'deploy', 'test', 'reviewer'])
    assert.match(header(name), /\|\| inputs\.runs-on \}\}(\n|$)/, name);
});
