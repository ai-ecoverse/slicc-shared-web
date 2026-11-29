import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { job, steps } from './pipeline-steps.mjs';

const dirs = [];
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const deploy = steps('deploy').find((step) => step.id === 'deploy');

function run(written, code = 0, before = '') {
  assert.ok(deploy, 'no deploy step');
  const dir = mkdtempSync(join(tmpdir(), 'pipeline-environment-url-'));
  dirs.push(dir);
  const output = join(dir, 'output');
  writeFileSync(output, before);
  const result = spawnSync('bash', ['-eo', 'pipefail', '-c', deploy.run], {
    env: {
      PATH: process.env.PATH,
      GITHUB_OUTPUT: output,
      WRITTEN: written,
      CODE: String(code),
      DEPLOY: 'printf %s "$WRITTEN" >> "$GITHUB_OUTPUT"; exit "$CODE"',
    },
    encoding: 'utf8',
  });
  return { status: result.status, stderr: result.stderr, file: readFileSync(output, 'utf8') };
}

function parse(file) {
  const lines = file.split('\n');
  const outputs = {};
  for (let at = 0; at < lines.length; at += 1) {
    const line = lines[at];
    if (!line) continue;
    const equals = line.indexOf('=');
    const heredoc = line.indexOf('<<');
    if (equals >= 0 && (heredoc < 0 || equals < heredoc)) {
      outputs[line.slice(0, equals).toLowerCase()] = line.slice(equals + 1);
    } else {
      assert.ok(heredoc >= 0, `not an output line: ${JSON.stringify(line)}`);
      const end = lines.indexOf(line.slice(heredoc + 2), at + 1);
      assert.ok(end > at, `no delimiter for ${JSON.stringify(line)}`);
      outputs[line.slice(0, heredoc).toLowerCase()] = lines.slice(at + 1, end).join('\n');
      at = end;
    }
  }
  return outputs;
}

function environmentUrl(written, code = 0, before = '') {
  const result = run(written, code, before);
  assert.equal(result.status, code, result.stderr);
  assert.match(result.file, /\nenvironment-url=[^\n]*\n$|^environment-url=[^\n]*\n$/);
  return { value: parse(result.file)['environment-url'], file: result.file };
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
  test(`the environment url output for ${JSON.stringify(raw)} is ${JSON.stringify(cleaned)}`, () => {
    assert.equal(environmentUrl(`url=${raw}\n`).value, cleaned);
  });
}

test('a scalar url at the end of the file without a newline', () => {
  const { value, file } = environmentUrl('url=https://example.test/path?x=1');
  assert.equal(value, 'https://example.test/path');
  assert.equal(parse(file).url, 'https://example.test/path?x=1');
});

test('a heredoc url whose delimiter ends the file without a newline', () => {
  const { value, file } = environmentUrl('url<<SLICC\nhttps://example.test/path?x=1#y\nSLICC');
  assert.equal(value, 'https://example.test/path');
  assert.equal(parse(file).url, 'https://example.test/path?x=1#y');
});

test('another output at the end of the file without a newline stays intact', () => {
  const { value, file } = environmentUrl('url=https://example.test/a?x=1\nname=value');
  assert.equal(value, 'https://example.test/a');
  assert.equal(parse(file).name, 'value');
});

test('output names are case-insensitive', () => {
  assert.equal(
    environmentUrl('URL=https://example.test/upper?x=1\n').value,
    'https://example.test/upper'
  );
  assert.equal(
    environmentUrl('Url<<D\nhttps://example.test/mixed#y\nD\n').value,
    'https://example.test/mixed'
  );
});

test('the last url written wins, across forms and casing', () => {
  const written = [
    'url=https://example.test/first?x=1',
    'URL<<D',
    'https://example.test/second?x=1',
    'D',
    'Url=https://example.test/third#y',
    '',
  ].join('\n');
  assert.equal(environmentUrl(written).value, 'https://example.test/third');
});

test('a heredoc of another name is skipped as a whole', () => {
  const written = [
    'other<<DELIM',
    'url=https://example.test/wrong?x=1',
    'DELIM',
    'url<<SLICC',
    'https://example.test/path?x=1#y',
    'SLICC',
    '',
  ].join('\n');
  assert.equal(environmentUrl(written).value, 'https://example.test/path');
});

test('an unterminated heredoc ends with an empty environment url', () => {
  const result = run('url=https://example.test/a\nother<<D\nvalue\n');
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.file.endsWith('\nvalue\nenvironment-url=\n'), result.file);
});

test('a url with a line break, carriage return or tab gives an empty environment url', () => {
  assert.equal(
    environmentUrl('url<<D\nhttps://example.test/a\nhttps://example.test/b\nD\n').value,
    ''
  );
  assert.equal(environmentUrl('url=https://example.test/a\r\n').value, '');
  assert.equal(environmentUrl('url=https://example.test/a\tb\n').value, '');
  assert.equal(environmentUrl('url=https://example.test/a\u0001\n').value, '');
});

test('an over-length url gives an empty environment url', () => {
  const path = 'a'.repeat(2048);
  assert.equal(environmentUrl(`url=https://example.test/${path}\n`).value, '');
  const query = `https://example.test/a?${'x'.repeat(2048)}`;
  assert.equal(environmentUrl(`url=${query}\n`).value, '');
  const long = `https://example.test/${'b'.repeat(1900)}`;
  assert.equal(environmentUrl(`url=${long}\n`).value, long);
});

test('an over-length result after cleaning gives an empty environment url', () => {
  const raw = `https://example.test/${' '.repeat(1000)}x`;
  assert.ok(raw.length <= 2048);
  assert.equal(environmentUrl(`url=${raw}\n`).value, '');
});

test('the environment url output written by the deploy command is replaced', () => {
  const written =
    'url=https://example.test/path?x=1\nenvironment-url=https://example.test/path?x=1\n';
  assert.equal(environmentUrl(written).value, 'https://example.test/path');
  assert.equal(environmentUrl('Environment-URL=https://example.test/a?x=1\n').value, '');
});

test('a failed deploy with an environment url output already written ends empty', () => {
  const written = 'url=https://example.test/path\nenvironment-url=https://example.test/path?x=1';
  const { value } = environmentUrl(written, 3);
  assert.equal(value, '');
});

test('a failed deploy with no output written ends empty and keeps its exit code', () => {
  const { value, file } = environmentUrl('', 7);
  assert.equal(value, '');
  assert.equal(file, 'environment-url=\n');
});

test('a failed deploy with a valid url ends empty', () => {
  assert.equal(environmentUrl('url=https://example.test/path\n', 1).value, '');
});

test('outputs written before the step are kept', () => {
  const { value, file } = environmentUrl('url=https://example.test/p?x=1\n', 0, 'early=1\n');
  assert.equal(value, 'https://example.test/p');
  assert.equal(parse(file).early, '1');
});

test('environment.url reads the environment url output, not the deploy url', () => {
  const body = job('deploy');
  const environment = /\n {4}environment:\n((?: {6}.*\n)+)/.exec(body)?.[1] ?? '';
  const urls = [...environment.matchAll(/^ {6}url: (.*)$/gm)].map((match) => match[1]);
  assert.deepEqual(urls, ['${{ steps.deploy.outputs.environment-url }}']);
  for (const url of urls) assert.doesNotMatch(url, /steps\.deploy\.outputs\.url\b(?!-)/);
  assert.doesNotMatch(environment, /steps\.deploy\.outputs\.url\b(?!-)/);
  const outputs = /\n {4}outputs:\n((?: {6}.*\n)+)/.exec(body)?.[1] ?? '';
  assert.match(outputs, /^ {6}url: \$\{\{ steps\.deploy\.outputs\.url \}\}$/m);
});

test('the deploy job writes only step outputs', () => {
  const body = job('deploy');
  assert.doesNotMatch(body, /GITHUB_STEP_SUMMARY|console\.log|echo /);
  for (const step of steps('deploy'))
    for (const value of Object.values(step.env))
      assert.doesNotMatch(value, /steps\.deploy\.outputs/, step.id ?? step.name);
});
