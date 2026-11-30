import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { evaluate, job, steps } from './pipeline-steps.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));
const workflow = readFileSync(join(root, '.github/workflows/pipeline.yml'), 'utf8');
const dirs = [];
after(() => {
  for (const dir of dirs) {
    try {
      chmodSync(dir, 0o700);
    } catch {}
    rmSync(dir, { recursive: true, force: true });
  }
});

function scratch() {
  const dir = mkdtempSync(join(tmpdir(), 'pipeline-test-secrets-'));
  dirs.push(dir);
  return dir;
}

const carrier = 'SLICC_TEST_SECRETS_JSON';
const input = 'SLICC_TEST_SECRETS';
const root0 = process.getuid?.() === 0;
const testSteps = steps('test');
const integration = testSteps.filter((step) => step.name === 'Integration tests');
const [plain, secret] = integration;
const jobs = [
  ...workflow.slice(workflow.indexOf('\njobs:\n')).matchAll(/^ {2}([a-z][\w-]*):$/gm),
].map((match) => match[1]);

const today = {
  TEST: '${{ inputs.test }}',
  GLOB: '${{ inputs.test-glob }}',
  FILES: '${{ fromJSON(needs.lint.outputs.split)[matrix.shard] }}',
  SHARD: '${{ matrix.shard }}',
  EXTRA_NODE_OPTIONS: '${{ inputs.node-options }}',
  STAGING_URL: '${{ needs.deploy.outputs.url }}',
  SLICC_ARTIFACTS: "${{ inputs.artifacts != '' && format('{0}/artifacts', runner.temp) || '' }}",
  FLAKY_RETRY: '${{ inputs.flaky-retry }}',
  FLAKY: '${{ needs.lint.outputs.flaky }}',
  STRICT: '${{ inputs.strict-tests }}',
  SHA: '${{ github.event.pull_request.head.sha || github.sha }}',
  TIMEOUT_MINUTES: '${{ inputs.timeout-minutes }}',
};
const todayScript = '38d7fcc96d2a4f9033e39368ce5b32db1d9663e181714e4ef4a219b12923f59e';

const mark = (name) => `${name.toLowerCase()}-${randomBytes(8).toString('hex')}`;
const own = {
  github_token: mark('gh'),
  AWS_BEARER_TOKEN_BEDROCK: mark('bedrock'),
  SLICC_ISSUES_TOKEN: mark('issues'),
  CLOUDFLARE_API_TOKEN: mark('cloudflare'),
};
const long = `L${'A'.repeat(99)}`;
const secrets = {
  ...own,
  DECLARED: mark('declared'),
  SECOND: mark('second'),
  UNDECLARED: mark('undeclared'),
  MULTI: `${mark('multi')}\n${mark('line')}`,
  EQUALS: `a=b=${mark('equals')}`,
  SPACED: ` ${mark('spaced')} \t`,
  EMPTY: '',
  [long]: mark('long'),
};
const values = (object) =>
  Object.values(object)
    .filter(Boolean)
    .flatMap((value) => [value, ...value.split('\n')])
    .filter((value) => value.trim().length > 6);

const dumpSource = `import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
const [out, stop] = process.argv.slice(2);
const linux = process.platform === 'linux';
const parent = (pid) =>
  linux
    ? Number(readFileSync('/proc/' + pid + '/stat', 'utf8').replace(/^[\\s\\S]*\\) /, '').split(' ')[1])
    : Number(execFileSync('ps', ['-o', 'ppid=', '-p', String(pid)], { encoding: 'utf8' }).trim());
const environ = (pid) =>
  linux
    ? readFileSync('/proc/' + pid + '/environ', 'latin1')
    : execFileSync('ps', ['-wwE', '-o', 'command=', '-p', String(pid)], { encoding: 'latin1' });
const chain = [];
for (let pid = process.pid; pid > 1 && pid !== Number(stop) && chain.length < 20; pid = parent(pid)) {
  chain.push({ pid, environ: environ(pid) });
}
writeFileSync(out, JSON.stringify({ env: process.env, chain }));
`;
const dumper = join(scratch(), 'dump.mjs');
writeFileSync(dumper, dumpSource);

const quote = (value) => `'${value.replace(/'/g, "'\\''")}'`;
const dump = (out, code = 0) =>
  `${quote(process.execPath)} ${quote(dumper)} ${quote(out)} ${process.pid}; exit ${code}`;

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

const runnerFiles = ['GITHUB_ENV', 'GITHUB_OUTPUT', 'GITHUB_STEP_SUMMARY'];

function prepare(path, state) {
  if (state.kind === 'absent' || state.kind === 'unset') return;
  if (state.kind === 'directory') {
    mkdirSync(path);
    return;
  }
  writeFileSync(path, state.bytes ?? '');
  if (state.mode !== undefined) chmodSync(path, state.mode);
}

function snapshot(path) {
  try {
    const stat = lstatSync(path);
    if (stat.isDirectory()) return { directory: readdirSync(path) };
    chmodSync(path, 0o600);
    const bytes = readFileSync(path);
    return { bytes: bytes.toString('hex'), mode: stat.mode & 0o777 };
  } catch {
    return { absent: true };
  }
}

function files(dir, skip) {
  const found = [];
  const walk = (at) => {
    for (const name of readdirSync(at)) {
      const path = join(at, name);
      if (path === skip) continue;
      let stat;
      try {
        stat = lstatSync(path);
      } catch {
        continue;
      }
      if (stat.isDirectory()) {
        try {
          walk(path);
        } catch {}
      } else if (stat.isFile()) {
        try {
          found.push({ path, text: readFileSync(path, 'latin1') });
        } catch {}
      }
    }
  };
  walk(dir);
  return found;
}

function run(options = {}) {
  const step = options.step ?? secret;
  const dir = scratch();
  const work = join(dir, 'work');
  mkdirSync(join(work, 'harness'), { recursive: true });
  if (!options.noShard) writeFileSync(join(work, 'harness', 'shard.cjs'), '');
  if (options.junitFile) writeFileSync(join(work, 'junit'), '');
  const temp = join(dir, 'temp');
  mkdirSync(temp);
  if (options.flaky)
    copyFileSync(join(root, 'bin', 'slicc-flaky.mjs'), join(temp, 'slicc-flaky.mjs'));
  const out = join(dir, 'dump.json');
  const script = join(dir, 'step.sh');
  writeFileSync(script, `${step.run}\n`);
  const state = options.state ?? { kind: 'file', bytes: '' };
  const env = {
    PATH: options.path ?? process.env.PATH,
    HOME: process.env.HOME,
    DISPLAY: ':0',
    TEST: options.test ?? `${options.prefix ?? ''}${dump(out, options.code ?? 0)}`,
    GLOB: 'test/none/*.test.mjs',
    FILES: '',
    SHARD: '0',
    EXTRA_NODE_OPTIONS: '',
    STAGING_URL: 'https://staging.example.test/',
    SLICC_ARTIFACTS: '',
    FLAKY_RETRY: options.flaky ? '1' : '0',
    FLAKY: '',
    STRICT: '',
    SHA: 'cafe',
    TIMEOUT_MINUTES: '20',
    RUNNER_TEMP: temp,
    RUNNER_NAME: 'fixture-runner',
    GITHUB_RUN_ID: '4242',
    GITHUB_RUN_ATTEMPT: '1',
  };
  const paths = {};
  for (const name of runnerFiles) {
    paths[name] = join(dir, name.toLowerCase());
    prepare(paths[name], state);
    if (state.kind !== 'unset') env[name] = paths[name];
  }
  if (step === secret && !options.noCarrier) {
    env[input] = options.names ?? 'DECLARED';
    env[carrier] = options.carrier ?? JSON.stringify(options.secrets ?? secrets);
  }
  Object.assign(env, options.env);
  const args = options.inline ? ['-e', '-o', 'pipefail', '-c', step.run] : ['-e', script];
  const result = spawnSync('bash', args, { cwd: work, env, encoding: 'utf8' });
  const after = Object.fromEntries(runnerFiles.map((name) => [name, snapshot(paths[name])]));
  const seen = existsSync(out) ? JSON.parse(readFileSync(out, 'utf8')) : undefined;
  return { ...result, dump: seen, dir, out, after, paths, script, env };
}

function before(state) {
  const dir = scratch();
  const path = join(dir, 'probe');
  prepare(path, state);
  return snapshot(path);
}

function noLeak(result, allowed = []) {
  const declared = new Set(allowed);
  const others = Object.fromEntries(Object.entries(secrets).filter(([key]) => !declared.has(key)));
  const forbidden = values(others);
  const all = values(secrets);
  for (const value of all) {
    assert.ok(!result.stdout.includes(value), 'a secret value in the step stdout');
    assert.ok(!result.stderr.includes(value), 'a secret value in the step stderr');
  }
  for (const { path, text } of files(result.dir, result.out)) {
    if (path === result.script) continue;
    for (const value of all) assert.ok(!text.includes(value), `a secret value in ${path}`);
  }
  if (!result.dump) return;
  for (const [key, value] of Object.entries(result.dump.env)) {
    assert.notEqual(key, carrier);
    assert.notEqual(key, input);
    for (const bad of forbidden) assert.ok(!value.includes(bad), `an undeclared value in ${key}`);
  }
  for (const { pid, environ } of result.dump.chain) {
    assert.ok(!environ.includes(`${carrier}=`), `the secrets object in the environment of ${pid}`);
    assert.ok(!environ.includes(`${input}=`), `the names in the environment of ${pid}`);
    for (const bad of forbidden) assert.ok(!environ.includes(bad), `an undeclared value in ${pid}`);
  }
}

function delivered(result, expected) {
  assert.ok(result.dump, `the test command did not run: ${result.stderr}`);
  const keys = Object.keys(secrets);
  const got = Object.fromEntries(
    Object.entries(result.dump.env).filter(([key]) => keys.includes(key))
  );
  assert.deepEqual(got, expected);
}

function refused(result) {
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.dump, undefined, 'the test command ran');
  assert.match(result.stderr, /::error title=Test secrets::/);
  noLeak(result);
}

const context = (event, value, fork = false) => ({
  github: {
    event_name: event,
    repository: 'owner/repo',
    event:
      event === 'pull_request'
        ? { pull_request: { head: { repo: { full_name: fork ? 'fork/repo' : 'owner/repo' } } } }
        : {},
  },
  inputs: { 'test-secrets': value },
  failed: false,
});

test('the test job has two Integration tests steps sharing one script, the second the only one with test-secrets', () => {
  assert.equal(integration.length, 2);
  assert.ok(plain.lines.some((line) => /^ {8}run: &integration-tests \|$/.test(line)));
  assert.ok(secret.lines.includes('        run: *integration-tests'));
  assert.equal(secret.run, plain.run);
  assert.equal(testSteps.indexOf(secret), testSteps.indexOf(plain) + 1);
  assert.deepEqual(secret.env, {
    ...plain.env,
    [input]: '${{ inputs.test-secrets }}',
    [carrier]: '${{ toJSON(secrets) }}',
  });
});

test('empty test-secrets: the step that runs has the environment and the script it has today', () => {
  assert.deepEqual(plain.env, today);
  const at = plain.run.indexOf('\nshard=node_modules/');
  const prelude = plain.run.slice(0, at + 1);
  const rest = plain.run.slice(at + 1);
  assert.match(prelude, /^if \[ -n "\$\{SLICC_TEST_SECRETS_JSON\+x\}" \]; then\n/);
  assert.match(prelude, /\nfi\n$/);
  assert.equal(createHash('sha256').update(rest).digest('hex'), todayScript);
  for (const event of ['pull_request', 'merge_group', 'push']) {
    assert.equal(evaluate(plain.if, context(event, '')), true, event);
    assert.equal(evaluate(secret.if, context(event, '')), false, event);
  }
  const stripped = { ...plain, run: rest };
  for (const code of [0, 3]) {
    const now = run({ step: plain, code });
    const then = run({ step: stripped, code });
    assert.equal(now.status, code, now.stderr);
    assert.equal(now.status, then.status);
    assert.equal(now.stdout + now.stderr, then.stdout + then.stderr);
    const keys = (result) =>
      Object.keys(result.dump.env)
        .filter((key) => !['_', 'SHLVL', 'OLDPWD'].includes(key))
        .sort();
    assert.deepEqual(keys(now), keys(then));
    for (const key of keys(now)) {
      if (
        [
          'TEST',
          'SLICC_TEST_JUNIT',
          'SLICC_TEST_DOWNLOADS',
          'NODE_OPTIONS',
          'PWD',
          'RUNNER_TEMP',
        ].includes(key)
      )
        continue;
      if (/^(GITHUB_ENV|GITHUB_OUTPUT|GITHUB_STEP_SUMMARY)$/.test(key)) continue;
      assert.equal(now.dump.env[key], then.dump.env[key], key);
    }
  }
});

test('test-secrets reaches the tests only on a pull request from the repo itself, never in the merge queue, on main or from a fork', () => {
  const rows = [
    ['pull_request', 'DECLARED', false, true],
    ['pull_request', 'DECLARED', true, false],
    ['pull_request', '', false, false],
    ['merge_group', 'DECLARED', false, false],
    ['push', 'DECLARED', false, false],
    ['workflow_dispatch', 'DECLARED', false, false],
  ];
  for (const [event, value, fork, expected] of rows) {
    const label = `${event} ${value} ${fork}`;
    const ctx = context(event, value, fork);
    assert.equal(evaluate(secret.if, ctx), expected, label);
    assert.equal(evaluate(plain.if, ctx), !expected, label);
  }
  const queued = run({ step: plain });
  assert.equal(queued.status, 0, queued.stderr);
  delivered(queued, {});
  noLeak(queued);
});

test('guard 1: an undeclared secret is absent from the Integration tests step environment', () => {
  const result = run({ names: 'DECLARED' });
  assert.equal(result.status, 0, result.stderr);
  delivered(result, { DECLARED: secrets.DECLARED });
  noLeak(result, ['DECLARED']);
  const environ = result.dump.chain.map((entry) => entry.environ).join('\n');
  for (const name of [...Object.keys(own), 'UNDECLARED', 'SECOND']) {
    assert.ok(!environ.includes(`${name}=`), name);
    assert.ok(!environ.includes(secrets[name]), name);
  }
});

const allowedSecretRefs = new Set([
  'AWS_BEARER_TOKEN_BEDROCK',
  'SLICC_ISSUES_TOKEN',
  'CLOUDFLARE_API_TOKEN',
]);
const carriers = [
  ['deploy', 'Secrets as environment variables', 'deploy-secrets'],
  ['release', 'Release secrets as environment variables', 'release-secrets'],
  ['test', 'Integration tests', 'test-secrets'],
];

test('guard 1: a declared test secret is present in no other step of any job, statically', () => {
  assert.ok(jobs.length >= 10, jobs.join(','));
  assert.equal(workflow.match(/toJSON\(secrets\)/g).length, carriers.length);
  let checked = 0;
  for (const name of jobs) {
    const body = job(name);
    const header = body.split(/\n {6}- /)[0];
    assert.doesNotMatch(header, /\bsecrets\b|test-secrets|SLICC_TEST_SECRETS/, name);
    for (const step of steps(name)) {
      checked += 1;
      const label = `${name} › ${step.name ?? step.id ?? step.uses ?? step.run?.slice(0, 30)}`;
      const isSecret = name === 'test' && step.raw === secret.raw;
      const isPlain = name === 'test' && step.raw === plain.raw;
      const carries =
        isSecret ||
        carriers.some(
          ([where, title]) => where !== 'test' && where === name && step.name === title
        );
      if (!carries) assert.doesNotMatch(step.raw, /toJSON\(secrets\)|\bsecrets\s*\[/, label);
      for (const match of step.raw.matchAll(/\bsecrets\.([A-Za-z_]\w*)/g))
        assert.ok(allowedSecretRefs.has(match[1]), `${label} reads secrets.${match[1]}`);
      if (isSecret) continue;
      assert.doesNotMatch(step.raw, /inputs\.test-secrets\s*!=|SLICC_TEST_SECRETS(_JSON)?:/, label);
      if (isPlain) {
        assert.match(step.if, /inputs\.test-secrets == ''/);
        continue;
      }
      assert.doesNotMatch(step.raw, /test-secrets|SLICC_TEST_SECRETS/, label);
    }
  }
  assert.ok(checked > 60, String(checked));
  for (const name of [
    'lint',
    'deploy',
    'reviewer',
    'context',
    'post',
    'review',
    'release',
    'windows',
  ])
    assert.doesNotMatch(job(name), /test-secrets|SLICC_TEST_SECRETS/, name);
  assert.match(job('reviewer'), /STAGING_URL: \$\{\{ needs\.deploy\.outputs\.url \}\}/);
});

function heredoc(jobName, title) {
  const step = steps(jobName).find((each) => each.name === title);
  assert.ok(step, title);
  return { step, script: /<<'EOF'\n([\s\S]*?)\nEOF/.exec(step.run)[1] };
}

test('guard 1: a declared test secret is present in no other step of any job, by running the steps that read the secrets object', () => {
  for (const [jobName, title, key] of carriers.slice(0, 2)) {
    const { step, script } = heredoc(jobName, title);
    const variable = Object.keys(step.env).find((name) => name !== 'SECRETS');
    assert.equal(step.env[variable], `\${{ inputs.${key} }}`);
    assert.equal(step.if, `inputs.${key} != ''`);
    for (const list of ['', 'SECOND', 'UNDECLARED MISSING']) {
      const result = spawnSync(process.execPath, ['--input-type=module'], {
        input: script,
        encoding: 'utf8',
        env: { PATH: process.env.PATH, SECRETS: JSON.stringify(secrets), [variable]: list },
      });
      assert.equal(result.status, 0, result.stderr);
      assert.ok(!result.stdout.includes(secrets.DECLARED), `${title} ${list}`);
      assert.ok(!result.stderr.includes(secrets.DECLARED), `${title} ${list}`);
    }
  }
  const withSecrets = run({ names: 'DECLARED' });
  assert.equal(withSecrets.status, 0, withSecrets.stderr);
  for (const name of runnerFiles)
    assert.deepEqual(withSecrets.after[name], before({ kind: 'file', bytes: '' }), name);
  const without = run({ step: plain });
  delivered(without, {});
  noLeak(without);
});

test('guard 2: the whole secrets object is unset before the test command runs, in its environment and every ancestor', () => {
  const result = run({ names: 'DECLARED SECOND' });
  assert.equal(result.status, 0, result.stderr);
  delivered(result, { DECLARED: secrets.DECLARED, SECOND: secrets.SECOND });
  noLeak(result, ['DECLARED', 'SECOND']);
  assert.ok(result.dump.chain.length >= 3, JSON.stringify(result.dump.chain.map((e) => e.pid)));
  assert.ok(!(carrier in result.dump.env));
  assert.ok(!(input in result.dump.env));
  const stepShell = result.dump.chain.at(-1).environ;
  assert.ok(stepShell.includes(secrets.DECLARED), 'the step shell keeps the declared secret');
  assert.ok(!stepShell.includes(own.AWS_BEARER_TOKEN_BEDROCK));
});

test('guard 2: the ancestor check sees a variable a shell unset without starting again', () => {
  const out = join(scratch(), 'dump.json');
  const result = spawnSync('bash', ['-c', `unset ${carrier}; ${dump(out)}`], {
    env: { PATH: process.env.PATH, [carrier]: JSON.stringify(secrets) },
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  const seen = JSON.parse(readFileSync(out, 'utf8'));
  assert.ok(!(carrier in seen.env));
  assert.ok(seen.chain.some((entry) => entry.environ.includes(`${carrier}=`)));
});

test('guard 2: the flaky rerun runs the tests with the declared secrets and without the secrets object', () => {
  const result = run({ names: 'DECLARED', flaky: true });
  assert.equal(result.status, 0, result.stderr);
  delivered(result, { DECLARED: secrets.DECLARED });
  noLeak(result, ['DECLARED']);
  for (const code of [4]) {
    const a = run({ step: plain, flaky: true, code });
    const b = run({ names: 'DECLARED', flaky: true, code });
    assert.equal(b.status, a.status, b.stderr);
    assert.notEqual(b.status, 0);
    noLeak(b, ['DECLARED']);
  }
});

test('guard 3: the step writes nothing to GITHUB_OUTPUT, GITHUB_ENV or the step summary, and has no env dump or xtrace', () => {
  for (const text of [secret.run, secret.raw]) {
    assert.doesNotMatch(text, /GITHUB_ENV|GITHUB_OUTPUT|GITHUB_STEP_SUMMARY|GITHUB_PATH/);
    assert.doesNotMatch(
      text,
      /\bset\s+-[a-wyz]*x|set\s+-o\s+xtrace|xtrace|\bprintenv\b|export\s+-p|declare\s+-[a-z]*p|typeset|\/proc\//
    );
    assert.doesNotMatch(text, /(^|[;&|(]\s*|\n\s*)(env|set)\s*($|[|>;)])/m);
    assert.doesNotMatch(
      text,
      /console\.\w+\(process\.env|process\.env\s*\)|JSON\.stringify\(process\.env/
    );
  }
  assert.doesNotMatch(secret.run, /2>\s*\/dev\/null\s*$|exec\s+2>/m);
  const contents = 'EARLY=1\nlater<<D\nvalue\nD\n';
  const result = run({
    names: 'DECLARED MULTI',
    state: { kind: 'file', bytes: contents },
    prefix: 'echo "::add-mask::masked-value" >&2; ',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /::add-mask::masked-value/);
  for (const name of runnerFiles)
    assert.deepEqual(result.after[name], before({ kind: 'file', bytes: contents }), name);
  noLeak(result, ['DECLARED', 'MULTI']);
});

const states = [
  ['absent', { kind: 'absent' }],
  ['unset', { kind: 'unset' }],
  ['empty', { kind: 'file', bytes: '' }],
  ['with content', { kind: 'file', bytes: 'EARLY=1\n' }],
  ['partly written', { kind: 'file', bytes: 'EARLY=1\nOTHER<<D\nhalf' }],
  ['UTF-8 byte order mark', { kind: 'file', bytes: '\uFEFFEARLY=1\n' }],
  ...wide('EARLY=1\n').map(([name, bytes]) => [name, { kind: 'file', bytes }]),
  ['a directory', { kind: 'directory' }],
  ['read-only, so a write fails', { kind: 'file', bytes: 'EARLY=1\n', mode: 0o400 }],
  ['write-only, so a read fails', { kind: 'file', bytes: 'EARLY=1\n', mode: 0o200 }],
];

test('every state of GITHUB_ENV, GITHUB_OUTPUT and the step summary leaves them as they were, keeps the exit status and delivers only the declared secrets', (t) => {
  for (const [name, state] of states) {
    if (root0 && state.mode !== undefined) {
      t.diagnostic(`${name} skipped as root`);
      continue;
    }
    for (const code of [0, 6]) {
      const label = `${name} ${code}`;
      const result = run({ names: 'DECLARED', state, code });
      assert.equal(result.status, code, `${label} ${result.stderr}`);
      for (const file of runnerFiles)
        assert.deepEqual(result.after[file], before(state), `${label} ${file}`);
      delivered(result, { DECLARED: secrets.DECLARED });
      noLeak(result, ['DECLARED']);
      const plainRun = run({ step: plain, state, code });
      assert.equal(plainRun.status, code, label);
    }
  }
});

test('the exit status of the test command is kept, a signal included, as without test-secrets', () => {
  for (const command of ['exit 0', 'exit 1', 'exit 7', 'exit 255', 'kill -TERM $$']) {
    const a = run({ step: plain, test: command });
    const b = run({ test: command });
    assert.equal(b.status, a.status, command);
    assert.equal(b.signal, a.signal, command);
    noLeak(b, ['DECLARED']);
  }
});

test('a step that fails before the tests fails the same with test-secrets, with no secret anywhere', () => {
  for (const options of [
    { noShard: true },
    { junitFile: true },
    { flaky: false, env: { FLAKY_RETRY: '1' } },
  ]) {
    const a = run({ step: plain, ...options });
    const b = run({ names: 'DECLARED', ...options });
    assert.notEqual(a.status, 0, JSON.stringify(options));
    assert.equal(b.status, a.status, JSON.stringify(options));
    assert.equal(b.dump, undefined);
    noLeak(b, ['DECLARED']);
  }
});

test('the step fails closed when it cannot start again without the secrets object', () => {
  const inline = run({ inline: true });
  refused(inline);
  assert.match(inline.stderr, /not a file/);
});

function fakeNode(body) {
  const bin = join(scratch(), 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'node'), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
  return `${bin}:${process.env.PATH}`;
}

test('the step fails closed when the helper is missing, fails, is killed or writes a partial or extra record', () => {
  const empty = join(scratch(), 'empty');
  mkdirSync(empty);
  const shapes = [
    ['no node', `${empty}:/usr/bin:/bin`],
    ['a failing helper', fakeNode('exit 3')],
    ['a helper that prints nothing', fakeNode('exit 0')],
    [
      'a partial record',
      fakeNode(`printf 'DECLARED=%s' "${secrets.DECLARED.slice(0, 9)}"; exit 0`),
    ],
    ['records without the end mark', fakeNode(`printf 'DECLARED=x\\0'; exit 0`)],
    ['a record after the end mark', fakeNode(`printf 'DECLARED=x\\0ok\\0OTHER=y\\0'; exit 0`)],
    ['an end mark and a failure', fakeNode(`printf 'DECLARED=x\\0ok\\0'; exit 2`)],
    ['a killed helper', fakeNode(`printf 'DECLARED=x\\0'; kill -KILL $$`)],
  ];
  const which = spawnSync('bash', ['-c', 'command -v node'], {
    env: { PATH: shapes[0][1] },
    encoding: 'utf8',
  });
  if (which.stdout.trim()) shapes.shift();
  for (const [name, path] of shapes) {
    const result = run({ path, names: 'DECLARED' });
    assert.equal(result.status, 1, `${name} ${result.stderr}`);
    assert.equal(result.dump, undefined, name);
    assert.match(result.stderr, /::error title=Test secrets::/, name);
    noLeak(result);
  }
});

test('one name, many names, duplicates, any case and any whitespace between names', () => {
  const rows = [
    ['DECLARED', { DECLARED: secrets.DECLARED }],
    ['declared', { DECLARED: secrets.DECLARED }],
    ['Declared DECLARED declared', { DECLARED: secrets.DECLARED }],
    ['DECLARED SECOND', { DECLARED: secrets.DECLARED, SECOND: secrets.SECOND }],
    ['  DECLARED\n\tSECOND\r\n', { DECLARED: secrets.DECLARED, SECOND: secrets.SECOND }],
    ['DECLARED    SECOND', { DECLARED: secrets.DECLARED, SECOND: secrets.SECOND }],
    [
      'MULTI EQUALS SPACED',
      { MULTI: secrets.MULTI, EQUALS: secrets.EQUALS, SPACED: secrets.SPACED },
    ],
    [long, { [long]: secrets[long] }],
  ];
  for (const [names, expected] of rows) {
    const result = run({ names });
    assert.equal(result.status, 0, `${JSON.stringify(names)} ${result.stderr}`);
    delivered(result, expected);
    noLeak(result, Object.keys(expected));
  }
});

test('a name with no secret behind it is left unset and an empty secret is set empty, as deploy-secrets does', () => {
  const result = run({ names: 'DECLARED MISSING EMPTY' });
  assert.equal(result.status, 0, result.stderr);
  delivered(result, { DECLARED: secrets.DECLARED, EMPTY: '' });
  assert.ok(!('MISSING' in result.dump.env));
  noLeak(result, ['DECLARED', 'EMPTY']);
  const { script } = heredoc('deploy', 'Secrets as environment variables');
  const deployed = spawnSync(process.execPath, ['--input-type=module'], {
    input: script,
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      SECRETS: JSON.stringify(secrets),
      DEPLOY_SECRETS: 'MISSING EMPTY',
    },
  });
  assert.equal(deployed.status, 0, deployed.stderr);
  assert.equal(deployed.stdout, 'EMPTY<<SLICC_EOF\n\nSLICC_EOF\n');
  const only = run({ names: 'MISSING' });
  assert.equal(only.status, 0, only.stderr);
  delivered(only, {});
});

test('a name with no secret behind it gets one warning naming its position, never the name', () => {
  const looksLikeValue = 'leaked_looking_value_0123456789';
  const rows = [
    ['DECLARED MISSING EMPTY', ['entry 2']],
    ['MISSING missing DECLARED', ['entry 1']],
    [`DECLARED ${looksLikeValue} MISSING`, ['entry 2', 'entry 3']],
    ['DECLARED EMPTY', []],
  ];
  for (const [names, entries] of rows) {
    const result = run({ names });
    assert.equal(result.status, 0, `${names} ${result.stderr}`);
    const warnings = result.stderr.split('\n').filter((line) => line.startsWith('::warning'));
    assert.deepEqual(
      warnings,
      entries.map(
        (entry) =>
          `::warning title=Test secrets::${entry} of test-secrets has no secret, so the tests run without it`
      ),
      names
    );
    for (const name of ['MISSING', 'missing', looksLikeValue])
      assert.ok(!result.stdout.includes(name) && !result.stderr.includes(name), `${names} ${name}`);
    assert.ok(result.dump, names);
    noLeak(result, ['DECLARED', 'EMPTY']);
  }
});

test('a caller secret whose name starts with SLICC_ but that the pipeline does not use is accepted and delivered', () => {
  const name = 'SLICC_KERNEL_STAGING_KEY_SECRET';
  const value = mark('caller');
  const result = run({ names: `DECLARED ${name}`, secrets: { ...secrets, [name]: value } });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.dump.env[name], value);
  assert.equal(result.dump.env.DECLARED, secrets.DECLARED);
  assert.doesNotMatch(result.stderr, /::(error|warning)/);
  noLeak(result, ['DECLARED']);
});

test('every SLICC_ name the pipeline sets or exports is refused as a test secret', () => {
  const used = [...new Set(workflow.match(/SLICC_[A-Z_]+/g))].filter(
    (name) => name !== 'SLICC_EOF'
  );
  for (const extra of ['SLICC_TEST_RETRY', 'SLICC_TEST_TIMES', 'SLICC_PIPELINE_X'])
    used.push(extra);
  assert.ok(used.includes('SLICC_REVIEW_CDP') && used.includes('SLICC_ARTIFACTS'));
  for (const name of used) {
    const result = run({ names: name, secrets: { ...secrets, [name]: mark('used') } });
    refused(result);
    assert.match(
      result.stderr,
      /is (a name the step or the runner uses|one of the pipeline's own secrets)/,
      name
    );
  }
});

test('both Integration tests paths run the step script under the same shell options as the runner default, bash -e', () => {
  assert.match(secret.run, /\n {2}exec "\$BASH" -e "\$0"\n/);
  assert.doesNotMatch(secret.run, /exec "\$BASH" [^\n]*(pipefail|--norc|--noprofile)/);
  assert.ok(!secret.lines.some((line) => /^ {8}shell:/.test(line)));
  assert.ok(!plain.lines.some((line) => /^ {8}shell:/.test(line)));
  assert.doesNotMatch(job('test'), /\n {4}defaults:/);
  const seen = (step) => {
    const dir = scratch();
    const log = join(dir, 'options');
    const hook = join(dir, 'hook.sh');
    writeFileSync(
      hook,
      `trap 'printf "%s|%s|%s\\n" "$0" "$-" "$(set -o | tr -s " \\t" " " | tr "\\n" ",")" >> ${quote(log)}' EXIT\n`
    );
    const result = run({ step, env: { BASH_ENV: hook } });
    assert.equal(result.status, 0, result.stderr);
    const lines = readFileSync(log, 'utf8')
      .split('\n')
      .filter((line) => line.startsWith(`${result.script}|`));
    assert.equal(lines.length, 1, lines.join('\n'));
    return lines[0].slice(result.script.length + 1);
  };
  const plainOptions = seen(plain);
  const secretOptions = seen(secret);
  assert.equal(secretOptions, plainOptions);
  assert.match(plainOptions.split('|')[0], /e/);
  assert.match(plainOptions, /pipefail off/);
});

test('the excluded names are those of deploy-secrets, and test-secrets refuses each, in any case, with a failing step', () => {
  const line = (text) => /const own = new Set\(\[[^\]]*\]\);/.exec(text)[0];
  const shared = line(secret.run);
  assert.equal(line(heredoc('deploy', 'Secrets as environment variables').script), shared);
  assert.equal(line(heredoc('release', 'Release secrets as environment variables').script), shared);
  const excluded = [...shared.matchAll(/'([^']+)'/g)].map((match) => match[1]);
  assert.deepEqual(excluded, [
    'github_token',
    'AWS_BEARER_TOKEN_BEDROCK',
    'SLICC_ISSUES_TOKEN',
    'CLOUDFLARE_API_TOKEN',
  ]);
  for (const name of excluded) {
    for (const spelled of [name, name.toLowerCase(), name.toUpperCase()]) {
      const result = run({ names: `DECLARED ${spelled}` });
      refused(result);
      assert.match(
        result.stderr,
        new RegExp(
          `::error title=Test secrets::${name.toUpperCase()} is one of the pipeline's own secrets`
        )
      );
    }
  }
});

test('malformed names are refused with a failing step that does not print them', () => {
  const rows = [
    'DECLARED,SECOND',
    'DECLARED;SECOND',
    'DE-CLARED',
    'DE.CLARED',
    'DE$CLARED',
    '$(DECLARED)',
    '"DECLARED"',
    '1DECLARED',
    'DÉCLARED',
    'DECLARED=x',
    `L${'A'.repeat(100)}`,
    'leaked-looking-value-0123456789',
  ];
  for (const token of rows) {
    const result = run({ names: `DECLARED ${token}` });
    refused(result);
    assert.match(result.stderr, /name 2 of test-secrets is not a secret name/, token);
    assert.ok(!result.stderr.includes(token), token);
  }
  for (const names of [' ', '\n', '\t \n']) {
    const result = run({ names });
    refused(result);
    assert.match(result.stderr, /names no secret/);
  }
});

test('names the step, the shell or the runner use are refused with a failing step', () => {
  const step = Object.keys(secret.env);
  const rows = [
    ...step,
    'PATH',
    'HOME',
    'BASH_ENV',
    'ENV',
    'SHELLOPTS',
    'NODE_OPTIONS',
    'LD_PRELOAD',
    'GITHUB_X',
    'RUNNER_TEMP',
    'ACTIONS_X',
    'SLICC_TEST_X',
    'SLICC_PIPELINE_X',
    'SLICC_ARTIFACTS',
    'SLICC_REVIEW_SIDE',
    'DISPLAY',
  ];
  for (const name of rows) {
    const result = run({ names: name, secrets: { ...secrets, [name]: mark('reserved') } });
    refused(result);
    assert.match(result.stderr, new RegExp(`${name} is a name the step or the runner uses`), name);
  }
});

test('a secrets object that is not JSON, or a value that cannot be an environment variable, fails the step without printing it', () => {
  const broken = run({ carrier: `{"DECLARED":"${secrets.DECLARED}"` });
  refused(broken);
  assert.ok(!broken.stderr.includes(secrets.DECLARED.slice(0, 12)));
  assert.match(broken.stderr, /not JSON/);
  const nul = run({
    names: 'DECLARED',
    secrets: { ...secrets, DECLARED: `${secrets.DECLARED}\0x` },
  });
  refused(nul);
  assert.match(nul.stderr, /DECLARED has a value that can't be an environment variable/);
});

test('GITHUB_RUN_ID, STAGING_URL and the environment url stay as they were', () => {
  const result = run({ names: 'DECLARED' });
  assert.equal(result.dump.env.GITHUB_RUN_ID, '4242');
  assert.equal(result.dump.env.STAGING_URL, 'https://staging.example.test/');
  assert.match(job('deploy'), /\n {6}url: \$\{\{ steps\.publish\.outputs\.url \}\}\n/);
  assert.match(job('deploy'), /\n {4}outputs:\n {6}url: \$\{\{ steps\.deploy\.outputs\.url \}\}\n/);
});
