import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fetchStub, job, steps } from './pipeline-steps.mjs';

const dirs = [];
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const scratch = () => {
  const dir = mkdtempSync(join(tmpdir(), 'slicc-private-review-'));
  dirs.push(dir);
  return dir;
};

const lint = steps('lint');
const step = lint.find((entry) => entry.id === 'review');
const neutral = 'bot review skipped: private-fix; reviewed privately';

function gate({ event = 'pull_request', labels = [], answers = [{ body: [] }], ...rest } = {}) {
  const dir = scratch();
  const output = join(dir, 'output');
  const api = fetchStub(dir, answers);
  const result = spawnSync('bash', ['-e', '-c', `: > "$GITHUB_OUTPUT"\n${step.run}`], {
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      GITHUB_OUTPUT: output,
      ...api.env,
      EVENT: event,
      BRANCH: 'feature/x',
      AUTHOR: 'someone',
      SENDER: 'someone',
      RENOVATE_GROUPS: '',
      RENOVATE_BOTS: '',
      LABELS: JSON.stringify(labels),
      PR: '7',
      GH_TOKEN: 'token',
      ...rest,
    },
  });
  const outputs = Object.fromEntries(
    readFileSync(output, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)])
  );
  return { ...result, outputs, calls: api.calls() };
}

const fetched = (calls) => calls.filter((call) => call.url);

test('the review step reads the labels from the event and the issues labels endpoint', () => {
  assert.equal(step.env.LABELS, '${{ toJSON(github.event.pull_request.labels.*.name) }}');
  assert.equal(step.env.PR, '${{ github.event.pull_request.number }}');
  assert.equal(step.env.GH_TOKEN, '${{ github.token }}');
  assert.match(step.run, /issues\/\$\{PR\}\/labels/);
  assert.match(step.run, /signal: AbortSignal\.timeout\(\d+\)/);
  assert.match(job('lint'), /\n {6}private: \$\{\{ steps\.review\.outputs\.private \}\}\n/);
  assert.match(
    job('lint'),
    /\n {4}permissions:\n(?: {6}[a-z-]+: read\n)*? {6}pull-requests: read\n/
  );
  assert.doesNotMatch(job('lint').split('\n    steps:')[0], /: write/);
});

test('a private-fix label in the event payload means no review', () => {
  const result = gate({ labels: ['bug', 'private-fix'] });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(result.outputs, { review: 'false', private: 'true' });
  assert.equal(result.stdout, 'bot review skipped: private-fix\n');
});

test('a private-fix label only the API reports means no review too', () => {
  const result = gate({
    labels: ['bug'],
    answers: [{ body: [{ name: 'bug' }, { name: 'private-fix' }] }],
  });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(result.outputs, { review: 'false', private: 'true' });
  assert.equal(result.stdout, 'bot review skipped: private-fix\n');
  assert.deepEqual(fetched(result.calls), [
    {
      url: 'https://api.test/repos/o/r/issues/7/labels?per_page=100',
      authorization: 'Bearer token',
      signal: true,
    },
  ]);
});

test('the API check retries before it answers', () => {
  const result = gate({
    answers: [{ status: 502 }, { error: 'socket hang up' }, { body: [{ name: 'private-fix' }] }],
  });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(result.outputs, { review: 'false', private: 'true' });
  assert.equal(fetched(result.calls).length, 3);
});

test('without the label a pull request is reviewed as before', () => {
  for (const labels of [[], ['bug', 'Private-Fix', 'private-fix-later']]) {
    const result = gate({ labels, answers: [{ body: labels.map((name) => ({ name })) }] });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.deepEqual(result.outputs, { review: 'true', private: 'false' });
    assert.equal(result.stdout, 'review=true\nprivate=false\n');
    assert.equal(fetched(result.calls).length, 1);
  }
});

test('the merge queue and Renovate pull requests keep their behaviour and call no API', () => {
  const queue = gate({ event: 'merge_group', LABELS: 'null', PR: '' });
  assert.equal(queue.status, 0, queue.stdout + queue.stderr);
  assert.deepEqual(queue.outputs, { review: 'false', private: 'false' });
  assert.deepEqual(fetched(queue.calls), []);
  const renovate = {
    BRANCH: 'renovate/vim',
    AUTHOR: 'renovate[bot]',
    SENDER: 'renovate[bot]',
  };
  const skipped = gate(renovate);
  assert.equal(skipped.status, 0, skipped.stdout + skipped.stderr);
  assert.deepEqual(skipped.outputs, { review: 'false', private: 'false' });
  assert.deepEqual(fetched(skipped.calls), []);
  const grouped = gate({ ...renovate, RENOVATE_GROUPS: 'vim' });
  assert.equal(grouped.status, 0, grouped.stdout + grouped.stderr);
  assert.deepEqual(grouped.outputs, { review: 'true', private: 'false' });
});

test('labels the API cannot give after three attempts fail the step', () => {
  for (const answers of [[{ status: 500 }], [{ error: 'timeout' }], [{ body: { message: 'x' } }]]) {
    const result = gate({ answers });
    assert.notEqual(result.status, 0, JSON.stringify(answers));
    assert.deepEqual(result.outputs, {});
    assert.equal(fetched(result.calls).length, 3);
    assert.deepEqual(
      result.calls.filter((call) => call.wait).map((call) => call.wait),
      [5000, 10000]
    );
    assert.match(result.stdout, /::error title=Review::could not read the labels/);
  }
});

const final = steps('review').find((entry) => entry.env.PRIVATE);

function check(env) {
  return spawnSync('bash', ['-e', '-c', final.run], {
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      EVENT: 'pull_request',
      REVIEW: 'false',
      PRIVATE: 'true',
      BEDROCK: 'true',
      FORK: 'false',
      INTEGRATION: 'success',
      ...env,
    },
  });
}

test('the final gate takes private from lint', () => {
  assert.ok(final, 'no gate step reads PRIVATE');
  assert.equal(final.env.PRIVATE, '${{ needs.lint.outputs.private }}');
});

test('the final gate passes a private-fix pull request on integration alone', () => {
  for (const env of [{}, { BEDROCK: 'false' }]) {
    const passed = check(env);
    assert.equal(passed.status, 0, passed.stdout + passed.stderr);
    assert.equal(passed.stdout, `${neutral}\n`);
  }
  for (const INTEGRATION of ['failure', 'cancelled', 'skipped', '']) {
    const failed = check({ INTEGRATION });
    assert.notEqual(failed.status, 0, INTEGRATION);
    assert.equal(failed.stdout, `${neutral}\n`);
  }
});

test('the final gate is unchanged without the label', () => {
  const plain = check({ PRIVATE: 'false' });
  assert.equal(plain.status, 0, plain.stdout);
  assert.equal(plain.stdout, 'no review for this pull request: integration success\n');
  const queue = check({ EVENT: 'merge_group', PRIVATE: '' });
  assert.equal(queue.status, 0);
  assert.equal(queue.stdout, 'merge queue: reviewed on the pull request\n');
  const missing = check({ PRIVATE: 'false', REVIEW: 'true' });
  assert.notEqual(missing.status, 0);
  assert.equal(missing.stdout, 'claude: no findings\ncodex: no findings\n');
});

test('context, reviewer and post run only when lint says review', () => {
  for (const name of ['context', 'reviewer', 'post']) {
    const header = job(name).split('\n    steps:')[0];
    const needs = /\n {4}needs: (.+)\n/.exec(header)?.[1] ?? '';
    assert.match(needs, /^(lint|\[(?:.*, )?lint(?:, .*)?\])$/, name);
    const condition = /\n {4}if: (.+)\n/.exec(header)?.[1] ?? '';
    assert.match(condition, /needs\.lint\.outputs\.review == '{1,2}true'{1,2}/, name);
    assert.doesNotMatch(condition, /\|\|/, name);
  }
});
