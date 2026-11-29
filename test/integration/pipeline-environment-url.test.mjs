import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { job, steps } from './pipeline-steps.mjs';

const dirs = [];
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const deploy = steps('deploy').find((step) => step.id === 'deploy');

function published(written) {
  assert.ok(deploy, 'no deploy step');
  const dir = mkdtempSync(join(tmpdir(), 'pipeline-environment-url-'));
  dirs.push(dir);
  const output = join(dir, 'output');
  writeFileSync(output, '');
  const result = spawnSync('bash', ['-eo', 'pipefail', '-c', deploy.run], {
    env: {
      PATH: process.env.PATH,
      GITHUB_OUTPUT: output,
      WRITTEN: written,
      DEPLOY: 'printf %s "$WRITTEN" >> "$GITHUB_OUTPUT"',
    },
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  const lines = readFileSync(output, 'utf8').split('\n');
  const found = lines.filter((line) => line.startsWith('environment-url='));
  assert.equal(found.length, 1, lines.join('\n'));
  return { value: found[0].slice('environment-url='.length), stdout: result.stdout };
}

const cases = [
  ['https://example.test/path?x=1', 'https://example.test/path'],
  ['https://example.test/path#y', 'https://example.test/path'],
  ['https://example.test/path?x=1#y', 'https://example.test/path'],
  ['https://user:pass@example.test/path?x=1', 'https://example.test/path'],
  ['https://example.test@other.test/path?x=1', 'https://other.test/path'],
  ['https://example.test:8443/app/?x=1#y', 'https://example.test:8443/app/'],
  ['https://example.test/app/', 'https://example.test/app/'],
  ['http://example.test/path', 'http://example.test/path'],
  ['https://example.test', 'https://example.test/'],
  ['not a url', ''],
  ['example.test/path?x=1', ''],
  ['ftp://example.test/path?x=1', ''],
  ['javascript:alert(1)', ''],
  ['', ''],
];

for (const [raw, cleaned] of cases) {
  test(`the environment url for ${JSON.stringify(raw)} is ${JSON.stringify(cleaned)}`, () => {
    const { value, stdout } = published(`url=${raw}\n`);
    assert.equal(value, cleaned);
    if (raw) assert.ok(!stdout.includes(raw), stdout);
  });
}

test('a multi-line url output and other outputs around it are read the way the runner reads them', () => {
  const written = [
    'other<<DELIM',
    'url=https://example.test/wrong?x=1',
    'DELIM',
    'url<<SLICC',
    'https://example.test/path?x=1#y',
    'SLICC',
    'name=a<<b',
    '',
  ].join('\n');
  assert.equal(published(written).value, 'https://example.test/path');
});

test('the last url the deploy command writes wins', () => {
  const written = 'url=https://example.test/first?x=1\nurl=https://example.test/second#y\n';
  assert.equal(published(written).value, 'https://example.test/second');
});

test('no url written publishes no environment url', () => {
  assert.equal(published('').value, '');
});

test('environment.url reads the cleaned output, never the raw deploy url', () => {
  const body = job('deploy');
  const environment = /\n {4}environment:\n((?: {6}.*\n)+)/.exec(body)?.[1] ?? '';
  const urls = [...environment.matchAll(/^ {6}url: (.*)$/gm)].map((match) => match[1]);
  assert.deepEqual(urls, ['${{ steps.deploy.outputs.environment-url }}']);
  for (const url of urls) assert.doesNotMatch(url, /steps\.deploy\.outputs\.url\b(?!-)/);
  assert.doesNotMatch(environment, /steps\.deploy\.outputs\.url\b(?!-)/);
  const outputs = /\n {4}outputs:\n((?: {6}.*\n)+)/.exec(body)?.[1] ?? '';
  assert.match(outputs, /^ {6}url: \$\{\{ steps\.deploy\.outputs\.url \}\}$/m);
});

test('the deploy job logs nothing of the url and writes no step summary', () => {
  const body = job('deploy');
  assert.doesNotMatch(body, /GITHUB_STEP_SUMMARY|console\.log|echo /);
  for (const step of steps('deploy'))
    for (const value of Object.values(step.env))
      assert.doesNotMatch(value, /steps\.deploy\.outputs/, step.id ?? step.name);
});

test('a failing deploy command publishes no environment url', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pipeline-environment-url-'));
  dirs.push(dir);
  const output = join(dir, 'output');
  appendFileSync(output, '');
  const result = spawnSync('bash', ['-eo', 'pipefail', '-c', deploy.run], {
    env: { PATH: process.env.PATH, GITHUB_OUTPUT: output, DEPLOY: 'exit 3' },
    encoding: 'utf8',
  });
  assert.equal(result.status, 3);
  assert.equal(readFileSync(output, 'utf8'), '');
});
