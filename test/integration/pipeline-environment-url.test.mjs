import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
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

const variable = 'SLICC_PIPELINE_ENVIRONMENT_URL_FILE';

function read(file) {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
}

function runDeploy(written, options = {}) {
  assert.ok(deploy, 'no deploy step');
  const { code = 0, before = '', envBefore = '', windows = false, command } = options;
  const temp = options.temp ?? scratch();
  const dir = scratch();
  const output = join(dir, 'output');
  const envFile = join(dir, 'env');
  writeFileSync(output, before);
  if (options.envDirectory) mkdirSync(envFile);
  else if (!options.envMissing) writeFileSync(envFile, envBefore);
  if (options.envMode !== undefined) chmodSync(envFile, options.envMode);
  const stepEnv = {
    PATH: options.path ?? process.env.PATH,
    GITHUB_OUTPUT: output,
    GITHUB_ENV: envFile,
    RUNNER_TEMP: temp,
    RUNNER_OS: windows ? 'Windows' : 'Linux',
    WRITTEN: written,
    CODE: String(code),
    DEPLOY: command ?? 'printf %s "$WRITTEN" >> "$GITHUB_OUTPUT"; exit "$CODE"',
    ...options.extraEnv,
  };
  if (options.envUnset) delete stepEnv.GITHUB_ENV;
  const result = step(deploy.run, stepEnv);
  if (options.envMode !== undefined) chmodSync(envFile, 0o600);
  const envText = read(envFile) ?? '';
  let envBytes;
  try {
    envBytes = readFileSync(envFile);
  } catch {}
  const handed = outputs(envText, windows)[variable.toLowerCase()];
  return { ...result, file: read(output), envText, envBytes, envFile, handed, temp };
}

function runPublish(env = {}, extra = {}) {
  assert.ok(publish, 'no publish step');
  const dir = scratch();
  const output = join(dir, 'output');
  writeFileSync(output, '');
  const result = step(publish.run, {
    PATH: process.env.PATH,
    GITHUB_OUTPUT: extra.output ?? output,
    ...env,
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

function pipeline(written, options = {}) {
  const deployed = runDeploy(written, options);
  if (options.code !== undefined && options.command === undefined)
    assert.equal(deployed.status, options.code, deployed.stderr);
  const raw = readdirSync(deployed.temp).filter((name) => pattern.test(name));
  const rawText = deployed.handed === undefined ? undefined : read(deployed.handed);
  const handoff = deployed.handed === undefined ? {} : { [variable]: deployed.handed };
  const published = options.skipPublish ? { file: '', status: null } : runPublish(handoff);
  const publishOutputs = outputs(published.file);
  return {
    value: environmentUrl(publishOutputs),
    deployed,
    published,
    publishOutputs,
    deployOutputs: outputs(deployed.file ?? '', options.windows),
    raw,
    rawText,
    temp: deployed.temp,
    left: readdirSync(deployed.temp),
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

test('the publish step runs always, right after deploy, never fails, and reads nothing from expressions', () => {
  assert.ok(publish, 'no publish step');
  assert.equal(all.indexOf(publish), all.indexOf(deploy) + 1);
  assert.equal(publish.if, 'always()');
  assert.equal(publish.continueOnError, true);
  assert.deepEqual(publish.env, {});
  assert.match(publish.run, /^set \+e\n/);
  assert.match(publish.run, /\nexit 0$/);
  assert.doesNotMatch(publish.raw, /\$\{\{/);
  assert.doesNotMatch(publish.run, /console\.|process\.std|echo |printf |readdir|RUNNER_TEMP/);
});

test('the deploy step writes no output of its own and nothing named environment-url', () => {
  assert.doesNotMatch(job('deploy'), /environment-url=|outputs\.environment-url/);
  assert.doesNotMatch(deploy.run, /FileSync\(GITHUB_OUTPUT,|>>\s*"?\$GITHUB_OUTPUT/);
  const written = 'url=https://example.test/a?x=1\nname=value';
  const result = pipeline(written, { code: 0, before: 'early=1\n' });
  assert.equal(result.deployed.file, `early=1\n${written}`);
  assert.equal(result.value, 'https://example.test/a');
});

test('the deploy job writes only step outputs', () => {
  const body = job('deploy');
  assert.doesNotMatch(body, /GITHUB_STEP_SUMMARY|console\.log|echo |upload-artifact/);
  for (const each of all)
    for (const env of Object.values(each.env))
      assert.doesNotMatch(env, /steps\.deploy\.outputs/, each.id ?? each.name);
});

test('the raw file is made after the command, private, handed over by path, and removed by publish', () => {
  const temp = scratch();
  const seen = join(scratch(), 'seen');
  const command = [
    `ls -A "$RUNNER_TEMP" > '${seen}'`,
    `env | grep -v '^STEP_SCRIPT=' | grep -E '^[A-Za-z_]+=' >> '${seen}' || true`,
    'printf "url=https://example.test/a?x=1\\n" >> "$GITHUB_OUTPUT"',
  ].join('; ');
  const deployed = runDeploy('', { temp, command, envBefore: 'EARLY=1\n' });
  assert.equal(deployed.status, 0, deployed.stderr);
  assert.doesNotMatch(readFileSync(seen, 'utf8'), /environment-url\.|URL_FILE|SLICC_PIPELINE/);
  const raw = readdirSync(temp).filter((name) => pattern.test(name));
  assert.equal(raw.length, 1);
  const file = join(temp, raw[0]);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(readFileSync(file, 'utf8'), 'https://example.test/a?x=1');
  assert.equal(deployed.envText, `EARLY=1\n${variable}=${file}\n`);
  assert.equal(deployed.stdout + deployed.stderr, '');
  const published = runPublish({ [variable]: file });
  assert.equal(published.status, 0, published.stderr);
  assert.equal(published.stdout + published.stderr, '');
  assert.equal(published.file, 'url=https://example.test/a\n');
  assert.deepEqual(readdirSync(temp), []);
});

test('the handover line starts on its own line, and a broken env file hands nothing over', () => {
  const joined = pipeline('url=https://example.test/a?x=1\n', { code: 0, envBefore: 'EARLY=1' });
  assert.equal(outputs(joined.deployed.envText).early, '1');
  assert.equal(joined.value, 'https://example.test/a');
  for (const envBefore of ['junk\n', 'OTHER<<D\nvalue\n', '=x\n']) {
    const broken = pipeline('url=https://example.test/a?x=1\n', { code: 0, envBefore });
    assert.equal(broken.deployed.handed, undefined, envBefore);
    assert.equal(broken.value, '', envBefore);
  }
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

test('a deploy killed mid-command leaves no file, no handover and no link', () => {
  const command =
    'printf "url=https://example.test/p?x=1\\nenvironment-url=https://example.test/raw/?k=v\\n" >> "$GITHUB_OUTPUT"; kill -KILL "$STEP_PID"; exit 9';
  const result = pipeline('', { command });
  assert.equal(result.deployed.signal, 'SIGKILL');
  assert.deepEqual(result.raw, []);
  assert.equal(result.deployed.handed, undefined);
  assert.equal(result.value, '');
});

test('a skipped publish step, or a missing variable or file, leaves no link', () => {
  const skipped = pipeline('url=https://example.test/p?x=1\n', { code: 0, skipPublish: true });
  assert.equal(skipped.value, '');
  assert.equal(environmentUrl({}), '');
  const unset = runPublish();
  assert.equal(unset.status, 0, unset.stderr);
  assert.equal(unset.file, 'url=\n');
  const missing = runPublish({ [variable]: join(scratch(), 'missing') });
  assert.equal(missing.status, 0, missing.stderr);
  assert.equal(missing.file, 'url=\n');
});

test('a variable pointing to a directory, a symlink or a file of another owner gives no link', () => {
  const dir = scratch();
  const target = join(dir, 'target');
  writeFileSync(target, 'https://example.test/a?x=1');
  const folder = join(dir, 'folder');
  mkdirSync(folder);
  const link = join(dir, 'link');
  symlinkSync(target, link);
  for (const path of [folder, link]) {
    const result = runPublish({ [variable]: path });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.file, 'url=\n', path);
  }
  assert.ok(statSync(folder).isDirectory());
  assert.ok(lstatSync(link).isSymbolicLink());
  const stub = join(dir, 'other-owner.mjs');
  writeFileSync(stub, 'const real = process.getuid();\nprocess.getuid = () => real + 1;\n');
  const other = runPublish({ [variable]: target, NODE_OPTIONS: `--import=${stub}` });
  assert.equal(other.status, 0, other.stderr);
  assert.equal(other.file, 'url=\n');
  assert.equal(readFileSync(target, 'utf8'), 'https://example.test/a?x=1');
  const owned = runPublish({ [variable]: target });
  assert.equal(owned.file, 'url=https://example.test/a\n');
  assert.equal(read(target), undefined);
});

test('an internal publish failure does not fail the step and leaves no link', () => {
  const deployed = runDeploy('url=https://example.test/p?x=1\n');
  assert.equal(deployed.status, 0, deployed.stderr);
  const handoff = { [variable]: deployed.handed };
  const empty = join(scratch(), 'bin');
  mkdirSync(empty);
  const failures = [
    runPublish({ ...handoff, PATH: empty }),
    runPublish({ ...handoff, NODE_OPTIONS: `--import=${join(empty, 'missing.mjs')}` }),
  ];
  for (const failed of failures) {
    assert.equal(failed.status, 0, failed.stderr);
    assert.equal(failed.file, '');
    assert.equal(environmentUrl(outputs(failed.file)), '');
  }
  const unwritable = runPublish(handoff, { output: empty });
  assert.equal(unwritable.status, 0, unwritable.stderr);
});

test('housekeeping failures in the deploy step keep the command exit status', () => {
  const fake = join(scratch(), 'bin');
  mkdirSync(fake);
  for (const name of ['chmod', 'mktemp', 'node']) {
    writeFileSync(join(fake, name), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  }
  const only = (name) => {
    const dir = join(scratch(), name);
    mkdirSync(dir);
    symlinkSync(join(fake, name), join(dir, name));
    return `${dir}:${process.env.PATH}`;
  };
  for (const name of ['chmod', 'mktemp', 'node']) {
    for (const code of [0, 6]) {
      const result = runDeploy('url=https://example.test/p?x=1\n', { code, path: only(name) });
      assert.equal(result.status, code, `${name} ${code} ${result.stderr}`);
    }
  }
  for (const code of [0, 6]) {
    const noTemp = runDeploy('url=https://example.test/p?x=1\n', {
      code,
      temp: join(fake, 'none'),
    });
    assert.equal(noTemp.status, code, noTemp.stderr);
    const noEnv = runDeploy('url=https://example.test/p?x=1\n', { code, envDirectory: true });
    assert.equal(noEnv.status, code, noEnv.stderr);
  }
});

test('an output file with a UTF-16 or UTF-32 byte order mark gives no link', () => {
  const dir = scratch();
  const text = 'url=https://example.test/a?x=1\n';
  const le16 = Buffer.from(text, 'utf16le');
  const be16 = Buffer.from(le16).swap16();
  const le32 = Buffer.alloc(text.length * 4);
  for (let at = 0; at < text.length; at += 1) le32.writeUInt32LE(text.charCodeAt(at), at * 4);
  const be32 = Buffer.from(le32).swap32();
  const encoded = [
    Buffer.concat([Buffer.from([0xff, 0xfe]), le16]),
    Buffer.concat([Buffer.from([0xfe, 0xff]), be16]),
    Buffer.concat([Buffer.from([0xff, 0xfe, 0, 0]), le32]),
    Buffer.concat([Buffer.from([0, 0, 0xfe, 0xff]), be32]),
    Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(`a=b\n${text}`)]),
    Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(`a=b\n${text}`)]),
  ];
  for (const [at, bytes] of encoded.entries()) {
    const file = join(dir, `written-${at}`);
    writeFileSync(file, bytes);
    const result = pipeline('', { command: `cat '${file}' >> "$GITHUB_OUTPUT"` });
    assert.equal(result.deployed.status, 0, result.deployed.stderr);
    assert.equal(result.rawText, '', String(at));
    assert.equal(result.value, '', String(at));
  }
});

function wide(text) {
  const le16 = Buffer.from(text, 'utf16le');
  const be16 = Buffer.from(le16).swap16();
  const le32 = Buffer.alloc(text.length * 4);
  for (let at = 0; at < text.length; at += 1) le32.writeUInt32LE(text.charCodeAt(at), at * 4);
  const be32 = Buffer.from(le32).swap32();
  return [
    ['UTF-16LE', Buffer.concat([Buffer.from([0xff, 0xfe]), le16])],
    ['UTF-16BE', Buffer.concat([Buffer.from([0xfe, 0xff]), be16])],
    ['UTF-32LE', Buffer.concat([Buffer.from([0xff, 0xfe, 0, 0]), le32])],
    ['UTF-32BE', Buffer.concat([Buffer.from([0, 0, 0xfe, 0xff]), be32])],
  ];
}

test('an env file with a UTF-16 or UTF-32 byte order mark stays unchanged and gives no link', () => {
  for (const [name, bytes] of wide('EARLY=1\n')) {
    for (const code of [0, 4]) {
      const label = `${name} ${code}`;
      const result = pipeline('url=https://example.test/a?x=1\n', { code, envBefore: bytes });
      assert.equal(result.deployed.status, code, label);
      assert.ok(result.deployed.envBytes.equals(bytes), label);
      assert.equal(result.deployed.handed, undefined, label);
      assert.deepEqual(result.raw, [], label);
      assert.deepEqual(result.left, [], label);
      assert.equal(result.value, '', label);
      assert.equal(result.deployed.stdout + result.deployed.stderr, '', label);
    }
  }
});

test('an env file with a UTF-8 byte order mark still gets the handover', () => {
  for (const envBefore of ['\uFEFFEARLY=1\n', '\uFEFFEARLY=1']) {
    const result = pipeline('url=https://example.test/a?x=1\n', { code: 0, envBefore });
    assert.equal(result.raw.length, 1, JSON.stringify(envBefore));
    const file = join(result.temp, result.raw[0]);
    assert.equal(result.deployed.envText, `\uFEFFEARLY=1\n${variable}=${file}\n`);
    assert.equal(outputs(result.deployed.envText).early, '1');
    assert.equal(result.deployed.handed, file);
    assert.equal(result.value, 'https://example.test/a');
    assert.deepEqual(result.left, []);
  }
});

test('an env file that cannot be read keeps the exit status and gives no handover', (t) => {
  const states = [['a directory', { envDirectory: true }]];
  if (process.getuid?.() === 0) t.diagnostic('write-only env file skipped as root');
  else states.push(['write-only', { envMode: 0o200, envBefore: 'EARLY=1\n' }]);
  for (const [name, state] of states) {
    for (const code of [0, 5]) {
      const label = `${name} ${code}`;
      const result = pipeline('url=https://example.test/a?x=1\n', { code, ...state });
      assert.equal(result.deployed.status, code, label);
      if (state.envDirectory) assert.deepEqual(readdirSync(result.deployed.envFile), [], label);
      else assert.equal(result.deployed.envText, 'EARLY=1\n', label);
      assert.equal(result.deployed.handed, undefined, label);
      assert.deepEqual(result.raw, [], label);
      assert.deepEqual(result.left, [], label);
      assert.equal(result.value, '', label);
      assert.equal(result.deployed.stdout + result.deployed.stderr, '', label);
    }
  }
});

test('an env file that cannot be appended to keeps the exit status and leaves no url', (t) => {
  const stub = join(scratch(), 'append-fails.mjs');
  writeFileSync(
    stub,
    [
      "import fs from 'node:fs';",
      "import { syncBuiltinESMExports } from 'node:module';",
      'const real = fs.appendFileSync;',
      'fs.appendFileSync = (path, data, ...rest) => {',
      '  if (path === process.env.GITHUB_ENV) {',
      '    real(path, data, ...rest);',
      "    throw Object.assign(new Error('no space'), { code: 'ENOSPC' });",
      '  }',
      '  return real(path, data, ...rest);',
      '};',
      'syncBuiltinESMExports();',
      '',
    ].join('\n')
  );
  const states = [['failing append', { extraEnv: { NODE_OPTIONS: `--import=${stub}` } }]];
  if (process.getuid?.() === 0) t.diagnostic('read-only env file skipped as root');
  else states.push(['read-only', { envMode: 0o400 }]);
  for (const [name, state] of states) {
    for (const code of [0, 5]) {
      const label = `${name} ${code}`;
      const result = pipeline('url=https://example.test/a?x=1\n', {
        code,
        envBefore: 'EARLY=1\n',
        ...state,
      });
      assert.equal(result.deployed.status, code, label);
      assert.equal(result.deployed.envText, 'EARLY=1\n', label);
      assert.equal(result.deployed.handed, undefined, label);
      assert.deepEqual(result.raw, [], label);
      assert.deepEqual(result.left, [], label);
      assert.equal(result.rawText, undefined, label);
      assert.equal(result.value, '', label);
      assert.equal(result.deployed.stdout + result.deployed.stderr, '', label);
    }
  }
});

test('a partial append is cut back, and an unset env file hands nothing over', () => {
  const stub = join(scratch(), 'append-partial.mjs');
  writeFileSync(
    stub,
    [
      "import fs from 'node:fs';",
      "import { syncBuiltinESMExports } from 'node:module';",
      'const real = fs.appendFileSync;',
      'fs.appendFileSync = (path, data, ...rest) => {',
      '  if (path === process.env.GITHUB_ENV) {',
      `    real(path, '${variable.slice(0, 12)}');`,
      "    throw Object.assign(new Error('no space'), { code: 'ENOSPC' });",
      '  }',
      '  return real(path, data, ...rest);',
      '};',
      'syncBuiltinESMExports();',
      '',
    ].join('\n')
  );
  const states = [
    ['partial append', { envBefore: 'EARLY=1\n', extraEnv: { NODE_OPTIONS: `--import=${stub}` } }],
    [
      'partial append after a line without newline',
      { envBefore: 'EARLY=1', extraEnv: { NODE_OPTIONS: `--import=${stub}` } },
    ],
    ['unset', { envUnset: true, envMissing: true }],
  ];
  for (const [name, state] of states) {
    for (const code of [0, 5]) {
      const label = `${name} ${code}`;
      const result = pipeline('url=https://example.test/a?x=1\n', { code, ...state });
      assert.equal(result.deployed.status, code, label);
      if (state.envUnset) assert.equal(result.deployed.envBytes, undefined, label);
      else assert.ok(result.deployed.envBytes.equals(Buffer.from(state.envBefore)), label);
      assert.equal(result.deployed.handed, undefined, label);
      assert.deepEqual(result.raw, [], label);
      assert.deepEqual(result.left, [], label);
      assert.equal(result.value, '', label);
      assert.equal(result.deployed.stdout + result.deployed.stderr, '', label);
    }
  }
});

test('a missing or empty env file gets the handover', () => {
  for (const [name, state, before] of [
    ['missing', { envMissing: true }, ''],
    ['empty', { envBefore: '' }, ''],
    ['ordinary', { envBefore: 'EARLY=1\n' }, 'EARLY=1\n'],
  ]) {
    const result = pipeline('url=https://example.test/a?x=1\n', { code: 0, ...state });
    assert.equal(result.raw.length, 1, name);
    const file = join(result.temp, result.raw[0]);
    assert.equal(result.deployed.envText, `${before}${variable}=${file}\n`, name);
    assert.equal(result.deployed.handed, file, name);
    assert.equal(result.value, 'https://example.test/a', name);
    assert.deepEqual(result.left, [], name);
  }
});

test('a failed deploy whose command hands over its own url file publishes only scheme, host and path', () => {
  const own = join(scratch(), 'own');
  writeFileSync(own, 'https://u:p@example.test/p?k=v#f');
  const command = `printf '%s=%s\\n' ${variable} '${own}' >> "$GITHUB_ENV"; exit 1`;
  const result = pipeline('', { command });
  assert.equal(result.deployed.status, 1, result.deployed.stderr);
  assert.equal(result.deployed.handed, own);
  assert.equal(result.published.status, 0, result.published.stderr);
  assert.doesNotMatch(result.published.file, /k=v|#f|u:p/);
  assert.equal(result.value, 'https://example.test/p');
});

test('an IDN or non-canonical IPv4 host is published canonical, without userinfo, query or fragment', () => {
  const rows = [
    ['https://bücher.example/p?k=v#f', 'https://xn--bcher-kva.example/p'],
    ['https://u:p@BÜCHER.example:443/p?k=v', 'https://xn--bcher-kva.example/p'],
    ['http://0x7f.1/p?k=v#f', 'http://127.0.0.1/p'],
    ['http://2130706433/p#f', 'http://127.0.0.1/p'],
    ['http://u:p@0177.0.0.01:80/p?k=v', 'http://127.0.0.1/p'],
  ];
  for (const [raw, cleaned] of rows) {
    const file = join(scratch(), 'raw');
    writeFileSync(file, raw);
    const result = runPublish({ [variable]: file });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.file, `url=${cleaned}\n`, raw);
    assert.equal(read(file), undefined, raw);
  }
});
