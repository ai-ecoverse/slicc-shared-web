import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { evaluate, job, steps } from './pipeline-steps.mjs';

const dirs = [];
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const all = steps('deploy');
const deploy = all.find((step) => step.id === 'deploy');
const publish = all.find((step) => step.id === 'publish');
const binBash = spawnSync('/bin/bash', ['-c', 'echo "${BASH_VERSINFO[0]}"'], { encoding: 'utf8' });
const stepBash = Number(binBash.stdout) >= 4 ? '/bin/bash' : 'bash';

function scratch() {
  const dir = mkdtempSync(join(tmpdir(), 'pipeline-environment-url-'));
  dirs.push(dir);
  return dir;
}

function outputs(text) {
  const body = text.startsWith('\uFEFF') ? text.slice(1) : text;
  const lines = body.split('\n');
  const found = {};
  for (let at = 0; at < lines.length; at += 1) {
    const line = lines[at];
    if (!line) continue;
    const equals = line.indexOf('=');
    const heredoc = line.indexOf('<<');
    if (equals >= 0 && (heredoc < 0 || equals < heredoc)) {
      if (equals === 0) return found;
      found[line.slice(0, equals).toLowerCase()] = line.slice(equals + 1);
      continue;
    }
    if (heredoc <= 0 || heredoc + 2 === line.length) return found;
    const end = lines.indexOf(line.slice(heredoc + 2), at + 1);
    if (end < 0) return found;
    found[line.slice(0, heredoc).toLowerCase()] = lines.slice(at + 1, end).join('\n');
    at = end;
  }
  return found;
}

function read(file) {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
}

function runDeploy(written, options = {}) {
  assert.ok(deploy, 'no deploy step');
  const { code = 0, command } = options;
  const dir = scratch();
  const output = join(dir, 'output');
  writeFileSync(output, options.before ?? '');
  const env = {
    PATH: process.env.PATH,
    GITHUB_OUTPUT: output,
    RUNNER_TEMP: dir,
    WRITTEN: written,
    CODE: String(code),
    DEPLOY: command ?? 'printf %s "$WRITTEN" >> "$GITHUB_OUTPUT"; exit "$CODE"',
    SLICC_PIPELINE_SECRETS: '',
  };
  const wrapper = 'export STEP_PID=$$; exec "$STEP_BASH" -p -e -c "$STEP_SCRIPT"';
  const result = spawnSync(stepBash, ['-c', wrapper], {
    env: { ...env, STEP_SCRIPT: deploy.run, STEP_BASH: stepBash },
    encoding: 'utf8',
  });
  const outcome = result.status === 0 ? 'success' : 'failure';
  return { ...result, outcome, file: read(output) ?? '', dir };
}

function runPublish(context, extra = {}) {
  assert.ok(publish, 'no publish step');
  const dir = scratch();
  const output = join(dir, 'output');
  writeFileSync(output, '');
  const env = {};
  for (const [key, value] of Object.entries(publish.env))
    env[key] = String(evaluate(value, { ...context, failed: false }) ?? '');
  const result = spawnSync('/bin/bash', ['-e', '-c', publish.run], {
    env: { PATH: process.env.PATH, GITHUB_OUTPUT: extra.output ?? output, ...env, ...extra.env },
    encoding: 'utf8',
  });
  return { ...result, file: read(output) ?? '' };
}

function environmentBlock() {
  return /\n {4}environment:\n((?: {6}.*\n)+)/.exec(job('deploy'))?.[1] ?? '';
}

function environmentUrl(publishOutputs) {
  const expression = /^ {6}url: (.*)$/m.exec(environmentBlock())?.[1];
  assert.ok(expression, 'no environment url');
  const context = { steps: { publish: { outputs: publishOutputs } }, failed: false };
  return String(evaluate(expression, context) || '');
}

const contextOf = (outcome, deployOutputs) => ({
  steps: { deploy: { outcome, outputs: deployOutputs } },
});

function pipeline(written, options = {}) {
  const deployed = runDeploy(written, options);
  if (options.code !== undefined && options.command === undefined)
    assert.equal(deployed.status, options.code, deployed.stderr);
  const deployOutputs = outputs(deployed.file);
  const published = options.skipPublish
    ? { file: '', status: null }
    : runPublish(contextOf(options.outcome ?? deployed.outcome, deployOutputs));
  const publishOutputs = outputs(published.file);
  return {
    value: environmentUrl(publishOutputs),
    deployed,
    published,
    publishOutputs,
    deployOutputs,
  };
}

const value = (written, options) => pipeline(written, options).value;
const cleanedOf = (raw, outcome = 'success') =>
  environmentUrl(outputs(runPublish(contextOf(outcome, { url: raw })).file));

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
    const result = pipeline(`url=${raw}\n`, { code: 0 });
    assert.equal(result.value, cleaned);
    assert.equal(result.published.status, 0, result.published.stderr);
    assert.equal(result.published.file, `url=${cleaned}\n`);
    assert.equal(result.deployOutputs.url, raw);
  });
}

test('the environment url comes from the publish step only', () => {
  const urls = [...environmentBlock().matchAll(/^ {6}url: (.*)$/gm)].map((match) => match[1]);
  assert.deepEqual(urls, ['${{ steps.publish.outputs.url }}']);
  assert.doesNotMatch(environmentBlock(), /steps\.deploy\.outputs/);
  const outputsBlock = /\n {4}outputs:\n((?: {6}.*\n)+)/.exec(job('deploy'))?.[1] ?? '';
  assert.equal(outputsBlock, '      url: ${{ steps.deploy.outputs.url }}\n');
});

test('the publish step runs always, right after deploy, never fails, and reads only the deploy outcome and url', () => {
  assert.ok(publish, 'no publish step');
  assert.equal(all.indexOf(publish), all.indexOf(deploy) + 1);
  assert.equal(all.at(-1), publish);
  assert.equal(publish.if, 'always()');
  assert.equal(publish.continueOnError, true);
  assert.deepEqual(publish.env, {
    RAW: "${{ steps.deploy.outcome == 'success' && steps.deploy.outputs.url || '' }}",
  });
  assert.match(publish.run, /^set \+e\n/);
  assert.match(publish.run, /\nexit 0$/);
  assert.doesNotMatch(publish.run, /\$\{\{/);
  assert.doesNotMatch(
    publish.run,
    /console\.|process\.std|echo |printf |readdir|RUNNER_TEMP|GITHUB_ENV/
  );
});

test('the deploy step writes no output of its own and nothing named environment-url', () => {
  assert.doesNotMatch(job('deploy'), /environment-url=|outputs\.environment-url/);
  assert.doesNotMatch(deploy.run, /GITHUB_OUTPUT|GITHUB_ENV/);
  const written = 'url=https://example.test/a?x=1\nname=value';
  const result = pipeline(written, { code: 0, before: 'early=1\n' });
  assert.equal(result.deployed.file, `early=1\n${written}`);
  assert.equal(result.value, 'https://example.test/a');
});

test('the deploy job writes only step outputs, and only publish reads the deploy url', () => {
  const body = job('deploy');
  assert.doesNotMatch(
    body,
    /GITHUB_STEP_SUMMARY|GITHUB_ENV|GITHUB_PATH|console\.log|upload-artifact/
  );
  for (const line of body.split('\n').filter((each) => /\becho /.test(each)))
    assert.match(line, /echo "::(warning|error) title=\$slicc_title::\$slicc_(line|error)" >&2/);
  for (const each of all)
    for (const env of Object.values(each.env))
      if (each !== publish) assert.doesNotMatch(env, /steps\.deploy\./, each.id ?? each.name);
});

test('a url with a line break, carriage return or tab gives an empty environment url', () => {
  assert.equal(value('url<<D\nhttps://example.test/a\nhttps://example.test/b\nD\n'), '');
  assert.equal(value('url=https://example.test/a\r\n'), '');
  assert.equal(value('url=https://example.test/a\tb\n'), '');
  assert.equal(value('url=https://example.test/a\u0001\n'), '');
});

test('an over-length url gives an empty environment url', () => {
  const path = 'a'.repeat(2048);
  assert.equal(value(`url=https://example.test/${path}\n`), '');
  const query = `https://example.test/a?${'x'.repeat(2048)}`;
  assert.equal(value(`url=${query}\n`), '');
  const long = `https://example.test/${'b'.repeat(1900)}`;
  assert.equal(value(`url=${long}\n`), long);
});

test('an over-length result after cleaning gives an empty environment url', () => {
  const raw = `https://example.test/${' '.repeat(1000)}x`;
  assert.ok(raw.length <= 2048);
  assert.equal(value(`url=${raw}\n`), '');
});

test('outputs the command names environment-url or publish do not reach the environment url', () => {
  const raw = 'https://example.test/raw/?k=v';
  assert.equal(
    value(`url=https://example.test/path?x=1\nenvironment-url=${raw}\n`),
    'https://example.test/path'
  );
  assert.equal(value(`Environment-URL=${raw}\n`), '');
  assert.equal(value(`publish=${raw}\nurl=https://example.test/p?x=1\n`), 'https://example.test/p');
  assert.equal(value(`publish<<D\n${raw}\nD\n`), '');
});

test('a failed, cancelled or skipped deploy with a valid url ends empty, and the deploy keeps its exit code', () => {
  for (const code of [1, 3, 7]) {
    const result = pipeline('url=https://example.test/path\n', { code });
    assert.equal(result.deployed.status, code);
    assert.equal(result.deployOutputs.url, 'https://example.test/path');
    assert.equal(result.value, '');
  }
  for (const outcome of ['failure', 'cancelled', 'skipped', ''])
    assert.equal(cleanedOf('https://example.test/path', outcome), '', outcome);
  assert.equal(cleanedOf('https://example.test/path'), 'https://example.test/path');
});

test('a failed, cancelled or skipped deploy puts no url in the publish step environment, which the runner prints before the step', () => {
  const url = 'https://example.test/secret-path?token=x';
  for (const outcome of ['failure', 'cancelled', 'skipped', '']) {
    const context = { ...contextOf(outcome, { url }), failed: false };
    const env = Object.fromEntries(
      Object.entries(publish.env).map(([key, value]) => [key, String(evaluate(value, context))])
    );
    assert.deepEqual(env, { RAW: '' }, outcome);
  }
  const success = { ...contextOf('success', { url }), failed: false };
  assert.equal(String(evaluate(publish.env.RAW, success)), url);
  const failed = pipeline(`url=${url}\n`, { code: 2 });
  assert.equal(failed.deployOutputs.url, url);
  assert.ok(!(failed.published.stdout + failed.published.stderr).includes('secret-path'));
  assert.equal(failed.published.file, 'url=\n');
  assert.equal(failed.value, '');
});

test('a deploy killed mid-command leaves no link', () => {
  const command =
    'printf "url=https://example.test/p?x=1\\n" >> "$GITHUB_OUTPUT"; kill -KILL "$STEP_PID"; exit 9';
  const result = pipeline('', { command });
  assert.equal(result.deployed.signal, 'SIGKILL');
  assert.equal(result.value, '');
});

test('a skipped publish step, or no url output, leaves no link', () => {
  const skipped = pipeline('url=https://example.test/p?x=1\n', { code: 0, skipPublish: true });
  assert.equal(skipped.value, '');
  assert.equal(environmentUrl({}), '');
  const none = pipeline('name=value\n', { code: 0 });
  assert.equal(none.published.file, 'url=\n');
  assert.equal(none.value, '');
});

test('an internal publish failure does not fail the step and leaves no link', () => {
  const context = contextOf('success', { url: 'https://example.test/p?x=1' });
  const empty = join(scratch(), 'bin');
  mkdirSync(empty);
  const failures = [
    runPublish(context, { env: { PATH: empty } }),
    runPublish(context, { env: { NODE_OPTIONS: `--import=${join(empty, 'missing.mjs')}` } }),
  ];
  for (const failed of failures) {
    assert.equal(failed.status, 0, failed.stderr);
    assert.equal(failed.file, '');
    assert.equal(environmentUrl(outputs(failed.file)), '');
  }
  const unwritable = runPublish(context, { output: empty });
  assert.equal(unwritable.status, 0, unwritable.stderr);
});

test('an IDN or non-canonical IPv4 host is published canonical, without userinfo, query or fragment', () => {
  const rows = [
    ['https://bücher.example/p?k=v#f', 'https://xn--bcher-kva.example/p'],
    ['https://u:p@BÜCHER.example:443/p?k=v', 'https://xn--bcher-kva.example/p'],
    ['http://0x7f.1/p?k=v#f', 'http://127.0.0.1/p'],
    ['http://2130706433/p#f', 'http://127.0.0.1/p'],
    ['http://u:p@0177.0.0.01:80/p?k=v', 'http://127.0.0.1/p'],
  ];
  for (const [raw, cleaned] of rows) assert.equal(cleanedOf(raw), cleaned, raw);
});
