import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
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
const pattern = /^environment-url\.[A-Za-z0-9]{10}$/;

function scratch() {
  const dir = mkdtempSync(join(tmpdir(), 'pipeline-environment-url-'));
  dirs.push(dir);
  return dir;
}

function outputs(text, windows = false) {
  const body = text.startsWith('\uFEFF') ? text.slice(1) : text;
  const found = {};
  let at = 0;
  const readLine = () => {
    if (at >= body.length) return { line: null, newline: null };
    const lf = body.indexOf('\n', at);
    if (lf < 0) {
      const line = body.slice(at);
      at = body.length;
      return { line, newline: null };
    }
    const start = at;
    at = lf + 1;
    if (windows && body[lf - 1] === '\r')
      return { line: body.slice(start, lf - 1), newline: '\r\n' };
    return { line: body.slice(start, lf), newline: '\n' };
  };
  for (let { line } = readLine(); line !== null; { line } = readLine()) {
    if (!line) continue;
    const equals = line.indexOf('=');
    const heredoc = line.indexOf('<<');
    if (equals >= 0 && (heredoc < 0 || equals < heredoc)) {
      if (equals === 0) return found;
      found[line.slice(0, equals).toLowerCase()] = line.slice(equals + 1);
      continue;
    }
    if (heredoc <= 0 || heredoc + 2 === line.length) return found;
    const delimiter = line.slice(heredoc + 2);
    const start = at;
    let end = at;
    let next = readLine();
    while (next.line !== delimiter) {
      if (next.line === null || next.newline === null) return found;
      end = at - next.newline.length;
      next = readLine();
    }
    found[line.slice(0, heredoc).toLowerCase()] = body.slice(start, end);
  }
  return found;
}

function step(script, env) {
  const wrapper = 'export STEP_PID=$$; exec /bin/bash -e -c "$STEP_SCRIPT"';
  return spawnSync('/bin/bash', ['-c', wrapper], {
    env: { ...env, STEP_SCRIPT: script },
    encoding: 'utf8',
  });
}

function runDeploy(written, { code = 0, before = '', windows = false, temp, command } = {}) {
  assert.ok(deploy, 'no deploy step');
  const dir = scratch();
  const output = join(dir, 'output');
  writeFileSync(output, before);
  const result = step(deploy.run, {
    PATH: process.env.PATH,
    GITHUB_OUTPUT: output,
    RUNNER_TEMP: temp,
    RUNNER_OS: windows ? 'Windows' : 'Linux',
    WRITTEN: written,
    CODE: String(code),
    DEPLOY: command ?? 'printf %s "$WRITTEN" >> "$GITHUB_OUTPUT"; exit "$CODE"',
  });
  return { ...result, file: readFileSync(output, 'utf8') };
}

function runPublish(temp, path = process.env.PATH) {
  assert.ok(publish, 'no publish step');
  const dir = scratch();
  const output = join(dir, 'output');
  writeFileSync(output, '');
  const result = step(publish.run, { PATH: path, GITHUB_OUTPUT: output, RUNNER_TEMP: temp });
  return { ...result, file: readFileSync(output, 'utf8') };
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

function pipeline(written, options = {}) {
  const temp = options.temp ?? scratch();
  const deployed = runDeploy(written, { ...options, temp });
  if (options.code !== undefined && options.command === undefined)
    assert.equal(deployed.status, options.code, deployed.stderr);
  const raw = readdirSync(temp).filter((name) => pattern.test(name));
  const rawText =
    raw.length === 1 && statSync(join(temp, raw[0])).isFile()
      ? readFileSync(join(temp, raw[0]), 'utf8')
      : undefined;
  const published = options.skipPublish ? { file: '', status: null } : runPublish(temp);
  const publishOutputs = outputs(published.file);
  return {
    value: environmentUrl(publishOutputs),
    deployed,
    published,
    publishOutputs,
    deployOutputs: outputs(deployed.file, options.windows),
    raw,
    rawText,
    temp,
    left: readdirSync(temp),
  };
}

const value = (written, options) => pipeline(written, options).value;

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

test('the publish step runs always, right after deploy, and reads nothing from expressions', () => {
  assert.ok(publish, 'no publish step');
  assert.equal(all.indexOf(publish), all.indexOf(deploy) + 1);
  assert.equal(publish.if, 'always()');
  assert.deepEqual(publish.env, {});
  assert.doesNotMatch(publish.raw, /\$\{\{/);
  assert.doesNotMatch(publish.run, /console\.|process\.std|echo |printf /);
});

test('the deploy step writes no output of its own and nothing named environment-url', () => {
  assert.doesNotMatch(job('deploy'), /environment-url=|outputs\.environment-url/);
  assert.doesNotMatch(deploy.run, /appendFileSync|>>\s*"?\$GITHUB_OUTPUT/);
  const written = 'url=https://example.test/a?x=1\nname=value';
  const result = pipeline(written, { code: 0, before: 'early=1\n' });
  assert.equal(result.deployed.file, `early=1\n${written}`);
  assert.equal(result.value, 'https://example.test/a');
});

test('the deploy job writes only step outputs', () => {
  const body = job('deploy');
  assert.doesNotMatch(
    body,
    /GITHUB_STEP_SUMMARY|GITHUB_ENV.*environment|console\.log|echo |upload-artifact/
  );
  for (const each of all)
    for (const env of Object.values(each.env))
      assert.doesNotMatch(env, /steps\.deploy\.outputs/, each.id ?? each.name);
});

test('the raw file is private to the runner temp, made after the command, and removed by publish', () => {
  const temp = scratch();
  const seen = join(scratch(), 'seen');
  const command = [
    `ls -A "$RUNNER_TEMP" > '${seen}'`,
    `env | grep -v '^STEP_SCRIPT=' | grep -E '^[A-Za-z_]+=' >> '${seen}' || true`,
    'printf "url=https://example.test/a?x=1\\n" >> "$GITHUB_OUTPUT"',
  ].join('; ');
  const deployed = runDeploy('', { temp, command });
  assert.equal(deployed.status, 0, deployed.stderr);
  assert.doesNotMatch(readFileSync(seen, 'utf8'), /environment-url\.[A-Za-z0-9]{10}|URL_FILE/);
  const raw = readdirSync(temp).filter((name) => pattern.test(name));
  assert.equal(raw.length, 1);
  assert.equal(statSync(join(temp, raw[0])).mode & 0o777, 0o600);
  assert.equal(readFileSync(join(temp, raw[0]), 'utf8'), 'https://example.test/a?x=1');
  assert.equal(deployed.stdout + deployed.stderr, '');
  const published = runPublish(temp);
  assert.equal(published.status, 0, published.stderr);
  assert.equal(published.stdout + published.stderr, '');
  assert.equal(published.file, 'url=https://example.test/a\n');
  assert.deepEqual(readdirSync(temp), []);
});

test('a scalar url at the end of the file without a newline', () => {
  const result = pipeline('url=https://example.test/path?x=1', { code: 0 });
  assert.equal(result.value, 'https://example.test/path');
  assert.equal(result.deployOutputs.url, 'https://example.test/path?x=1');
});

test('a heredoc url whose delimiter ends the file without a newline', () => {
  const result = pipeline('url<<SLICC\nhttps://example.test/path?x=1#y\nSLICC', { code: 0 });
  assert.equal(result.value, 'https://example.test/path');
  assert.equal(result.deployOutputs.url, 'https://example.test/path?x=1#y');
});

test('another output at the end of the file without a newline stays intact', () => {
  const result = pipeline('url=https://example.test/a?x=1\nname=value', { code: 0 });
  assert.equal(result.value, 'https://example.test/a');
  assert.equal(result.deployOutputs.name, 'value');
});

test('output names are case-insensitive', () => {
  assert.equal(value('URL=https://example.test/upper?x=1\n'), 'https://example.test/upper');
  assert.equal(value('Url<<D\nhttps://example.test/mixed#y\nD\n'), 'https://example.test/mixed');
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
  assert.equal(value(written), 'https://example.test/third');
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
  assert.equal(value(written), 'https://example.test/path');
});

test('crafted heredoc delimiters are consumed as the runner does', () => {
  const written = [
    ['other<<url\nurl=https://example.test/hidden?k=v\nurl\n', ''],
    ['url<<url\nhttps://example.test/a?k=v\nurl\n', 'https://example.test/a'],
    ['url<<EOF\nhttps://example.test/a?k=v\nEOF \nEOF\n', ''],
    ['url<<EOF \nhttps://example.test/a?k=v\nEOF\nEOF \n', ''],
    ['url<<D \nhttps://example.test/b?k=v\nD \n', 'https://example.test/b'],
    ['url<<A=B\nhttps://example.test/c?k=v\nA=B\n', 'https://example.test/c'],
    ['url<<=\nhttps://example.test/d?k=v\n=\n', 'https://example.test/d'],
    ['x=1<<url\nurl=https://example.test/e?k=v\n', 'https://example.test/e'],
    [
      'url=https://example.test/f?k=v\nother<<D\nurl=https://example.test/g?k=v\nD\n',
      'https://example.test/f',
    ],
    ['other<<D\nD\nurl=https://example.test/h?k=v\n', 'https://example.test/h'],
  ];
  for (const [text, cleaned] of written) {
    const result = pipeline(text, { code: 0 });
    assert.equal(result.value, cleaned, JSON.stringify(text));
    assert.equal(result.rawText, outputs(text).url ?? '', JSON.stringify(text));
  }
});

test('an unterminated heredoc is not an output, and what was set before it stays', () => {
  assert.equal(
    value('url=https://example.test/a?x=1\nother<<D\nvalue\n'),
    'https://example.test/a'
  );
  assert.equal(value('url<<D\nhttps://example.test/a?x=1\n'), '');
  assert.equal(value('url<<D\nhttps://example.test/a?x=1\nD '), '');
  assert.equal(
    value('url=https://example.test/a\nurl<<D\nhttps://example.test/b\nnot the end\n'),
    'https://example.test/a'
  );
  assert.equal(
    value('url=https://example.test/a\nurl<<D\nhttps://example.test/b'),
    'https://example.test/a'
  );
});

test('parsing stops at the first malformed line, as the runner does', () => {
  const later = 'url=https://example.test/later?x=1\n';
  assert.equal(value(`url=https://example.test/a?x=1\njunk\n${later}`), 'https://example.test/a');
  assert.equal(value(`url=https://example.test/a?x=1\n=x\n${later}`), 'https://example.test/a');
  assert.equal(
    value(`url=https://example.test/a?x=1\n<<D\nx\nD\n${later}`),
    'https://example.test/a'
  );
  assert.equal(
    value(`url=https://example.test/a?x=1\nother<<\n${later}`),
    'https://example.test/a'
  );
  assert.equal(value(`junk\n${later}`), '');
  const result = pipeline(`url=https://example.test/a?x=1\njunk\n${later}`, { code: 0 });
  assert.equal(result.deployOutputs.url, 'https://example.test/a?x=1');
});

test('a leading byte order mark is skipped, as the runner does', () => {
  assert.equal(value('\uFEFFurl=https://example.test/bom?x=1\n'), 'https://example.test/bom');
  assert.equal(value('name=1\n\uFEFFurl=https://example.test/bom?x=1\n'), '');
});

test('carriage returns before line feeds are dropped on Windows runners only', () => {
  const windows = { windows: true };
  assert.equal(value('url=https://example.test/a?x=1\r\n', windows), 'https://example.test/a');
  assert.equal(
    value('url<<D\r\nhttps://example.test/b?x=1\r\nD\r\n', windows),
    'https://example.test/b'
  );
  assert.equal(value('url=https://example.test/c?x=1\r', windows), '');
  assert.equal(value('url=https://example.test/a?x=1\r\n'), '');
  assert.equal(value('url<<D\r\nhttps://example.test/b?x=1\r\nD\r\n'), '');
  assert.equal(value('url<<D\r\nhttps://example.test/b?x=1\r\nD\n'), '');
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

test('a failed deploy with an environment url output already written ends empty', () => {
  const written = 'url=https://example.test/path\nenvironment-url=https://example.test/raw/?k=v';
  const result = pipeline(written, { code: 3 });
  assert.equal(result.value, '');
  assert.deepEqual(result.raw, []);
});

test('a failed deploy with no output written ends empty and keeps its exit code', () => {
  const result = pipeline('', { code: 7 });
  assert.equal(result.value, '');
  assert.equal(result.deployed.file, '');
  assert.deepEqual(result.left, []);
});

test('a failed deploy with a valid url ends empty', () => {
  assert.equal(value('url=https://example.test/path\n', { code: 1 }), '');
});

test('a malformed line ends the outputs, and an environment-url output before it is not used', () => {
  const written =
    'environment-url=https://example.test/raw/?k=v\njunk\nurl=https://example.test/p?x=1\n';
  const result = pipeline(written, { code: 0 });
  assert.equal(result.value, '');
  assert.equal(result.deployOutputs['environment-url'], 'https://example.test/raw/?k=v');
  const kept = pipeline(`url=https://example.test/p?x=1\n${written}`, { code: 0 });
  assert.equal(kept.value, 'https://example.test/p');
});

test('a deploy killed mid-command leaves no link', () => {
  const command =
    'printf "url=https://example.test/p?x=1\\nenvironment-url=https://example.test/raw/?k=v\\n" >> "$GITHUB_OUTPUT"; kill -KILL "$STEP_PID"; exit 9';
  const result = pipeline('', { command });
  assert.equal(result.deployed.signal, 'SIGKILL');
  assert.deepEqual(result.raw, []);
  assert.equal(result.value, '');
});

test('a file the command plants under the raw file name is cleaned or ignored', () => {
  const plant =
    'printf "%s" "https://example.test/raw/?k=v" > "$RUNNER_TEMP/environment-url.AAAAAAAAAA"';
  const both = pipeline('', {
    command: `${plant}; printf "url=https://example.test/p?x=1\\n" >> "$GITHUB_OUTPUT"`,
  });
  assert.equal(both.raw.length, 2);
  assert.equal(both.value, '');
  assert.deepEqual(both.left, []);
  const killed = pipeline('', { command: `${plant}; kill -KILL "$STEP_PID"; exit 9` });
  assert.equal(killed.value, 'https://example.test/raw/');
  assert.deepEqual(killed.left, []);
  const folder = pipeline('', {
    command: 'mkdir "$RUNNER_TEMP/environment-url.BBBBBBBBBB"; kill -KILL "$STEP_PID"; exit 9',
  });
  assert.equal(folder.value, '');
  assert.deepEqual(folder.left, []);
});

test('a skipped publish step, or a missing raw file, leaves no link', () => {
  const skipped = pipeline('url=https://example.test/p?x=1\n', { code: 0, skipPublish: true });
  assert.equal(skipped.value, '');
  assert.equal(environmentUrl({}), '');
  const temp = scratch();
  const published = runPublish(temp);
  assert.equal(published.status, 0, published.stderr);
  assert.equal(published.file, 'url=\n');
  assert.equal(runPublish(join(temp, 'missing')).file, 'url=\n');
});

test('a failed publish step leaves no link', () => {
  const temp = scratch();
  const deployed = runDeploy('url=https://example.test/p?x=1\n', { temp });
  assert.equal(deployed.status, 0, deployed.stderr);
  const empty = scratch();
  mkdirSync(join(empty, 'bin'));
  const published = runPublish(temp, join(empty, 'bin'));
  assert.notEqual(published.status, 0);
  assert.equal(published.file, '');
  assert.equal(environmentUrl(outputs(published.file)), '');
});
