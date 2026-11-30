import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  accessSync,
  chmodSync,
  constants,
  copyFileSync,
  existsSync,
  lstatSync,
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
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { evaluate, job, jobEnv, steps } from './pipeline-steps.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));
const workflow = readFileSync(join(root, '.github/workflows/pipeline.yml'), 'utf8');
const linux = process.platform === 'linux';
const dirs = [];
const xvfbs = new Map();
const commandLine = (pid) => {
  try {
    if (linux) return readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0');
    return execFileSync('/bin/ps', ['-ww', '-o', 'command=', '-p', String(pid)], {
      encoding: 'utf8',
    })
      .trim()
      .split(' ');
  } catch {
    return [];
  }
};
function stopXvfb(pid) {
  const fake = xvfbs.get(pid);
  if (fake === undefined) return false;
  xvfbs.delete(pid);
  if (!commandLine(pid).includes(fake)) return false;
  try {
    process.kill(pid, 'SIGKILL');
    return true;
  } catch {
    return false;
  }
}
after(() => {
  for (const pid of [...xvfbs.keys()]) stopXvfb(pid);
  for (const dir of dirs) {
    try {
      chmodSync(dir, 0o700);
    } catch {}
    rmSync(dir, { recursive: true, force: true });
  }
});

function scratch(prefix = 'pipeline-test-secrets-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

const input = 'SLICC_TEST_SECRETS';
const slots = Array.from({ length: 8 }, (_, at) => `PIPELINE_TEST_SECRET_${at + 1}`);
const root0 = process.getuid?.() === 0;
const testSteps = steps('test');
const integration = testSteps.filter((step) => step.name === 'Integration tests');
const [plain, secret] = integration;
const jobs = [
  ...workflow.slice(workflow.indexOf('\njobs:\n')).matchAll(/^ {2}([a-z][\w-]*):$/gm),
].map((match) => match[1]);
const shellLine = secret.lines.map((line) => /^ {8}shell: (.+)$/.exec(line)?.[1]).find(Boolean);
const which = (name, path = process.env.PATH) =>
  spawnSync('/bin/sh', ['-c', `command -v ${name}`], {
    env: { PATH: path },
    encoding: 'utf8',
  }).stdout.trim();
const binBash = spawnSync('/bin/bash', ['-c', 'echo "${BASH_VERSINFO[0]}"'], { encoding: 'utf8' });
const stepBash = Number(binBash.stdout) >= 4 ? '/bin/bash' : which('bash');
const realSleep = which('sleep');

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
const command =
  'if [ "$FLAKY_RETRY" -gt 0 ]; then\n  node "$RUNNER_TEMP/slicc-flaky.mjs" retry\nelse\n  bash -eo pipefail -c "$TEST"\nfi';
const exportBlock =
  'for slicc_at in "${!slicc_names[@]}"; do\n  if [ -n "${slicc_values[slicc_at]}" ]; then export "${slicc_names[slicc_at]}=${slicc_values[slicc_at]}"; fi\ndone\nunset -v slicc_at slicc_names slicc_values\n';

const mark = (name) => `${name.toLowerCase()}-${randomBytes(8).toString('hex')}`;
const long = `L${'A'.repeat(99)}`;
const values = {
  DECLARED: mark('declared'),
  SECOND: mark('second'),
  THIRD: mark('third'),
  MULTI: `${mark('multi')}\n${mark('line')}`,
  EQUALS: `a=b=${mark('equals')}`,
  SPACED: ` ${mark('spaced')} \t`,
  HEREDOC: `${mark('heredoc')}\nEOF\nPATH=/nowhere\nSLICC_EOF\n<<EOF\n'"$(id)\`id\`\\`,
  [long]: mark('long'),
};
const pieces = (list) =>
  list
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
    : Number(execFileSync('/bin/ps', ['-o', 'ppid=', '-p', String(pid)], { encoding: 'utf8' }).trim());
const environ = (pid) =>
  linux
    ? readFileSync('/proc/' + pid + '/environ', 'latin1')
    : execFileSync('/bin/ps', ['-wwE', '-o', 'command=', '-p', String(pid)], { encoding: 'latin1' });
const hex = (text, encoding) => Buffer.from(text, encoding).toString('hex');
const chain = [];
for (let pid = process.pid; pid > 1 && pid !== Number(stop) && chain.length < 20; pid = parent(pid)) {
  chain.push({ pid, environ: hex(environ(pid), 'latin1') });
}
const env = Object.fromEntries(Object.entries(process.env).map(([key, value]) => [key, hex(value, 'utf8')]));
writeFileSync(out, JSON.stringify({ env, chain }));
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

const flipFile = 'test/none/flip.test.mjs';
const flipKnown = JSON.stringify({
  known: {
    [createHash('sha256').update(`${flipFile}\u0000flips`).digest('hex').slice(0, 16)]: {
      issue: 3,
      commit: null,
    },
  },
  changed: [],
});
const junitOf = (body) =>
  `<?xml version="1.0" encoding="utf-8"?><testsuites><testsuite name="flips"><testcase name="flips" file="${flipFile}">${body}</testcase></testsuite></testsuites>`;
const flipTest = (first, retried) =>
  [
    'if [ -z "${SLICC_TEST_RETRY-}" ]; then',
    `  printf '%s\\n' ${quote(junitOf('<failure message="first try"/>'))} > "$SLICC_TEST_JUNIT"`,
    `  ${dump(first, 1)}`,
    'else',
    `  printf '%s\\n' ${quote(junitOf(''))} > "$SLICC_TEST_JUNIT"`,
    `  ${dump(retried, 0)}`,
    'fi',
  ].join('\n');

const runnerFiles = ['GITHUB_ENV', 'GITHUB_OUTPUT', 'GITHUB_STEP_SUMMARY', 'GITHUB_PATH'];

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

function readDump(path) {
  if (!existsSync(path)) return undefined;
  const raw = JSON.parse(readFileSync(path, 'utf8'));
  return {
    env: Object.fromEntries(
      Object.entries(raw.env).map(([key, value]) => [
        key,
        Buffer.from(value, 'hex').toString('utf8'),
      ])
    ),
    chain: raw.chain.map(({ pid, environ }) => ({
      pid,
      environ: Buffer.from(environ, 'hex').toString('latin1'),
    })),
  };
}

function files(dir) {
  const found = [];
  const walk = (at) => {
    for (const name of readdirSync(at)) {
      const path = join(at, name);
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

function holders(needles) {
  const found = [];
  if (linux) {
    for (const name of readdirSync('/proc')) {
      if (!/^\d+$/.test(name)) continue;
      let text;
      try {
        text = readFileSync(`/proc/${name}/environ`, 'latin1');
      } catch {
        continue;
      }
      if (needles.some((needle) => text.includes(needle))) found.push(Number(name));
    }
    return found;
  }
  const listing = execFileSync('/bin/ps', ['-wwE', '-axo', 'pid=,command='], {
    encoding: 'latin1',
    maxBuffer: 1 << 28,
  });
  for (const line of listing.split('\n')) {
    if (needles.some((needle) => line.includes(needle)))
      found.push(Number(line.trim().split(' ')[0]));
  }
  return found.filter((pid) => pid !== process.pid);
}

function fakes(dir) {
  const bin = join(dir, 'fake-bin');
  mkdirSync(bin);
  const pidfile = join(dir, 'xvfb.pid');
  writeFileSync(
    join(bin, 'Xvfb'),
    `#!/bin/bash -p\nprintf '%s\\n' "$$" > ${quote(pidfile)}\nexec -a "$0" ${quote(realSleep)} 60\n`,
    { mode: 0o755 }
  );
  writeFileSync(join(bin, 'sleep'), '#!/bin/bash -p\nexit 0\n', { mode: 0o755 });
  return { bin, pidfile, xvfb: join(bin, 'Xvfb') };
}

function settle(path) {
  for (
    let at = 0;
    at < 60 && !(existsSync(path) && readFileSync(path, 'utf8').endsWith('\n'));
    at += 1
  )
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
}

function run(options = {}) {
  const step = options.step ?? secret;
  const dir = scratch(options.scratch);
  const work = join(dir, 'work');
  mkdirSync(join(work, 'harness'), { recursive: true });
  if (!options.noShard) writeFileSync(join(work, 'harness', 'shard.cjs'), '');
  if (options.junitFile) writeFileSync(join(work, 'junit'), '');
  if (options.flip) {
    mkdirSync(join(work, 'test', 'none'), { recursive: true });
    writeFileSync(join(work, flipFile), '');
  }
  const temp = join(dir, 'temp');
  mkdirSync(temp);
  if (options.flaky)
    copyFileSync(join(root, 'bin', 'slicc-flaky.mjs'), join(temp, 'slicc-flaky.mjs'));
  const out = join(dir, 'dump.json');
  const script = join(dir, 'step.sh');
  writeFileSync(script, `${options.run ?? step.run}\n`);
  const fake = fakes(dir);
  const state = options.state ?? { kind: 'file', bytes: '' };
  const env = {
    PATH: `${options.prefixPath ? `${options.prefixPath}:` : ''}${fake.bin}:${options.path ?? process.env.PATH}`,
    HOME: process.env.HOME,
    TEST:
      options.test ??
      (options.flip
        ? flipTest(join(dir, 'first.json'), out)
        : `${options.prefix ?? ''}${dump(out, options.code ?? 0)}`),
    GLOB: 'test/none/*.test.mjs',
    FILES: '',
    SHARD: '0',
    EXTRA_NODE_OPTIONS: '',
    STAGING_URL: 'https://staging.example.test/',
    SLICC_ARTIFACTS: '',
    FLAKY_RETRY: options.flaky ? '1' : '0',
    FLAKY: options.flip === 'known' ? flipKnown : '',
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
  const given = options.slots ?? [values.DECLARED];
  if (step === secret) {
    env[input] = options.names ?? 'DECLARED';
    for (const [at, slot] of slots.entries()) env[slot] = given[at] ?? '';
  }
  Object.assign(env, options.env);
  const [shell, ...flags] =
    step === secret ? shellLine.replace(' {0}', '').split(' ') : ['bash', '-e'];
  const args = [...flags, script];
  const result = spawnSync(step === secret ? stepBash : shell, args, {
    cwd: work,
    env,
    encoding: 'utf8',
  });
  const { pidfile, xvfb: xvfbPath } = options.fake ?? fake;
  if (existsSync(out)) settle(pidfile);
  const xvfb = existsSync(pidfile) ? Number(readFileSync(pidfile, 'utf8')) : undefined;
  if (xvfb) xvfbs.set(xvfb, xvfbPath);
  const held = options.holders ? holders(pieces(given)) : undefined;
  const stopped = xvfb ? stopXvfb(xvfb) : false;
  const after = Object.fromEntries(runnerFiles.map((name) => [name, snapshot(paths[name])]));
  const seen = readDump(out);
  const first = readDump(join(dir, 'first.json'));
  const dumps = [seen, first].filter(Boolean);
  return {
    ...result,
    dump: seen,
    first,
    dumps,
    dir,
    work,
    temp,
    out,
    after,
    paths,
    script,
    env,
    given,
    xvfb,
    stopped,
    held,
  };
}

function before(state) {
  const dir = scratch();
  const path = join(dir, 'probe');
  prepare(path, state);
  return snapshot(path);
}

function noLeak(result, allowed = []) {
  const all = pieces(result.given);
  const forbidden = pieces(result.given.filter((value) => !allowed.includes(value)));
  for (const value of all) {
    assert.ok(!result.stdout.includes(value), 'a slot value in the step stdout');
    assert.ok(!result.stderr.includes(value), 'a slot value in the step stderr');
  }
  const scanned = files(result.dir);
  assert.equal(
    scanned.some(({ path }) => path === result.out),
    existsSync(result.out),
    'the scan covers the environment dump'
  );
  for (const { path, text } of scanned) {
    for (const value of all) assert.ok(!text.includes(value), `a slot value in ${path}`);
  }
  for (const dump of result.dumps) {
    for (const [key, value] of Object.entries(dump.env)) {
      assert.ok(!key.startsWith('PIPELINE_TEST_SECRET_'), key);
      assert.notEqual(key, input);
      for (const bad of forbidden) assert.ok(!value.includes(bad), `an undeclared value in ${key}`);
    }
    for (const { pid, environ } of dump.chain.slice(0, -1)) {
      assert.doesNotMatch(
        environ,
        /(^|[\0 ])PIPELINE_TEST_SECRET_\d=/,
        `a slot in the environment of ${pid}`
      );
      assert.ok(!environ.includes(`${input}=`), `the names in the environment of ${pid}`);
      for (const bad of forbidden)
        assert.ok(!environ.includes(bad), `an undeclared value in ${pid}`);
    }
  }
}

const known = [...Object.keys(values), 'LEFTHOOK', 'MISSING', 'EMPTY', 'SLICC_KERNEL_KEY'];

function delivered(result, expected) {
  assert.ok(result.dump, `the test command did not run: ${result.stderr}`);
  const got = Object.fromEntries(
    Object.entries(result.dump.env).filter(([key]) => known.includes(key))
  );
  assert.deepEqual(got, expected);
}

function refused(result) {
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.dump, undefined, 'the test command ran');
  assert.match(result.stderr, /::error title=Test secrets::/);
  assert.equal(result.xvfb, undefined, 'the step went on after the error');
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

const preludeOf = (run) => run.slice(0, run.indexOf('shard=node_modules/'));

test('the test job has two Integration tests steps: the existing one unchanged, and one that alone takes the numbered slots', () => {
  assert.equal(integration.length, 2);
  assert.equal(testSteps.indexOf(secret), testSteps.indexOf(plain) + 1);
  assert.deepEqual(plain.env, today);
  assert.equal(createHash('sha256').update(plain.run).digest('hex'), todayScript);
  assert.ok(!plain.lines.some((line) => /^ {8}shell:/.test(line)));
  assert.equal(shellLine, '/bin/bash -p -e {0}');
  assert.deepEqual(secret.env, {
    ...today,
    [input]: '${{ inputs.test-secrets }}',
    ...Object.fromEntries(slots.map((slot) => [slot, `\${{ secrets.${slot} }}`])),
  });
  const prelude = preludeOf(secret.run);
  const rest = secret.run.slice(prelude.length);
  assert.equal(rest.split(exportBlock).length, 2);
  assert.equal(rest.replace(exportBlock, ''), plain.run);
  assert.ok(rest.indexOf(exportBlock) > rest.indexOf('nohup Xvfb'));
  assert.ok(rest.endsWith(`${exportBlock}${command}`));
  const declared = /\n {4}secrets:\n((?: {6}.*\n)+)/.exec(workflow)[1];
  for (const slot of slots)
    assert.match(declared, new RegExp(`\\n? {6}${slot}:\\n {8}required: false\\n`));
  assert.doesNotMatch(workflow, /PIPELINE_TEST_SECRET_9/);
});

test('an empty input changes no step: the existing step runs with the environment and the script it has today', () => {
  for (const event of ['pull_request', 'merge_group', 'push']) {
    assert.equal(evaluate(plain.if, context(event, '')), true, event);
    assert.equal(evaluate(secret.if, context(event, '')), false, event);
  }
  for (const code of [0, 3]) {
    const result = run({ step: plain, code });
    assert.equal(result.status, code, result.stderr);
    assert.equal(result.dump.env.DISPLAY, ':99');
    assert.ok(result.xvfb, 'the step started Xvfb');
    delivered(result, {});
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
});

test('secrets.PIPELINE_TEST_SECRET_n is read only in the env of the one Integration tests step, never at job or workflow level or in a step that writes GITHUB_ENV, GITHUB_OUTPUT or GITHUB_PATH', () => {
  const refs = [...workflow.matchAll(/secrets\.PIPELINE_TEST_SECRET_\d+/g)];
  assert.equal(refs.length, slots.length);
  const head = workflow.slice(0, workflow.indexOf('\njobs:\n'));
  assert.doesNotMatch(head, /secrets\.PIPELINE_TEST_SECRET_/);
  assert.doesNotMatch(head.slice(head.indexOf('\npermissions:')), /PIPELINE_TEST_SECRET_/);
  assert.ok(jobs.length >= 10, jobs.join(','));
  let checked = 0;
  for (const name of jobs) {
    const body = job(name);
    const header = body.split(/\n {6}- /)[0];
    assert.doesNotMatch(header, /PIPELINE_TEST_SECRET_|test-secrets|SLICC_TEST_SECRETS/, name);
    assert.deepEqual(
      Object.keys(jobEnv(name)).filter((key) => key.startsWith('PIPELINE_')),
      [],
      name
    );
    for (const step of steps(name)) {
      checked += 1;
      const label = `${name} › ${step.name ?? step.id ?? step.uses ?? step.run?.slice(0, 30)}`;
      if (name === 'test' && step.raw === secret.raw) {
        const envLines = secret.lines.filter((line) =>
          /PIPELINE_TEST_SECRET_\d+: \$\{\{/.test(line)
        );
        assert.equal(envLines.length, slots.length);
        for (const line of envLines) assert.match(line, /^ {10}PIPELINE_TEST_SECRET_\d+: /);
        assert.equal((step.raw.match(/secrets\./g) ?? []).length, slots.length);
        assert.doesNotMatch(
          step.raw,
          /toJSON\(secrets\)|GITHUB_ENV|GITHUB_OUTPUT|GITHUB_PATH|GITHUB_STEP_SUMMARY/
        );
        continue;
      }
      assert.doesNotMatch(step.raw, /PIPELINE_TEST_SECRET_/, label);
      if (name === 'test' && step.raw === plain.raw) {
        assert.match(step.if, /inputs\.test-secrets == ''/);
        continue;
      }
      assert.doesNotMatch(step.raw, /test-secrets|SLICC_TEST_SECRETS/, label);
    }
  }
  assert.ok(checked > 60, String(checked));
  assert.doesNotMatch(job('test'), /toJSON\(secrets\)/);
  assert.equal(workflow.match(/toJSON\(secrets\)/g).length, 2);
});

test('the prelude runs no external command: no substitution, pipe, redirection into a file or here-document', () => {
  const prelude = preludeOf(secret.run);
  assert.doesNotMatch(prelude, /\$\((?!\()|`|<\(|>\(|<<|\|\s*[a-z]|>\s*[^&\s]/);
  const words = new Set();
  for (const line of prelude.split('\n')) {
    const first = /^\s*(?:(?:if !|if|elif|for|while|until|then|do)\s+)?([^\s=(]+)/.exec(line)?.[1];
    if (first && !/^[a-z_]+(\[|\+?=)/.test(line.trim())) words.add(first);
  }
  const builtins = new Set([
    '[',
    '[[',
    'set',
    'for',
    'done',
    'fi',
    'echo',
    'exit',
    'unset',
    'continue',
    'IFS',
    'else',
  ]);
  for (const word of words) assert.ok(builtins.has(word) || /^slicc_/.test(word), word);
});

test('the declared values reach the test command intact, under their names, with nothing undeclared', () => {
  const rows = [
    ['DECLARED', [values.DECLARED], { DECLARED: values.DECLARED }],
    ['declared', [values.DECLARED], { DECLARED: values.DECLARED }],
    [
      'DECLARED SECOND',
      [values.DECLARED, values.SECOND],
      { DECLARED: values.DECLARED, SECOND: values.SECOND },
    ],
    [
      '  DECLARED\n\tSECOND\r\n',
      [values.DECLARED, values.SECOND],
      { DECLARED: values.DECLARED, SECOND: values.SECOND },
    ],
    [
      'DECLARED    second',
      [values.DECLARED, values.SECOND],
      { DECLARED: values.DECLARED, SECOND: values.SECOND },
    ],
    [
      'MULTI EQUALS SPACED HEREDOC',
      [values.MULTI, values.EQUALS, values.SPACED, values.HEREDOC],
      {
        MULTI: values.MULTI,
        EQUALS: values.EQUALS,
        SPACED: values.SPACED,
        HEREDOC: values.HEREDOC,
      },
    ],
    [long, [values[long]], { [long]: values[long] }],
    [
      'A1 A2 A3 A4 A5 A6 A7 DECLARED',
      ['1', '2', '3', '4', '5', '6', '7', values.DECLARED],
      { DECLARED: values.DECLARED },
    ],
  ];
  for (const [names, given, expected] of rows) {
    const result = run({ names, slots: given });
    assert.equal(result.status, 0, `${JSON.stringify(names)} ${result.stderr}`);
    delivered(result, expected);
    noLeak(result, given);
    assert.doesNotMatch(result.stderr, /::(error|warning)/);
  }
  const eight = run({
    names: 'A1 A2 A3 A4 A5 A6 A7 A8',
    slots: ['1', '2', '3', '4', '5', '6', '7', '8'],
  });
  assert.equal(eight.status, 0, eight.stderr);
  for (let at = 1; at <= 8; at += 1) assert.equal(eight.dump.env[`A${at}`], String(at));
});

test('the test command sees the variables the existing step gives it plus the declared names, and no slot or name list', () => {
  const base = run({ step: plain });
  const result = run({ names: 'DECLARED SECOND', slots: [values.DECLARED, values.SECOND] });
  assert.equal(result.status, 0, result.stderr);
  const keys = (env) =>
    Object.keys(env)
      .filter((key) => !['_', 'TEST', 'OLDPWD'].includes(key))
      .sort();
  assert.deepEqual(keys(result.dump.env), [...keys(base.dump.env), 'DECLARED', 'SECOND'].sort());
  for (const key of keys(base.dump.env)) {
    if (
      /^(RUNNER_TEMP|PWD|PATH|SLICC_TEST_JUNIT|SLICC_TEST_DOWNLOADS|NODE_OPTIONS|GITHUB_\w+)$/.test(
        key
      )
    )
      continue;
    assert.equal(result.dump.env[key], base.dump.env[key], key);
  }
  noLeak(result, result.given);
});

test('after the step no process but the test command held a declared value: Xvfb starts before the values are exported', () => {
  const result = run({
    names: 'DECLARED SECOND',
    slots: [values.DECLARED, values.SECOND],
    holders: true,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.xvfb, 'the step started Xvfb');
  assert.equal(result.dump.env.DISPLAY, ':99');
  assert.deepEqual(result.held, []);
  delivered(result, { DECLARED: values.DECLARED, SECOND: values.SECOND });
});

test('the teardown kills a recorded Xvfb only while its command line is still the fake Xvfb, and only once', () => {
  const result = run();
  assert.ok(result.xvfb, 'the step started Xvfb');
  assert.equal(result.stopped, true);
  assert.equal(xvfbs.has(result.xvfb), false);
  assert.equal(stopXvfb(result.xvfb), false);
  const other = spawn(realSleep, ['60'], { stdio: 'ignore' });
  try {
    xvfbs.set(other.pid, fakes(scratch()).xvfb);
    assert.equal(stopXvfb(other.pid), false);
    assert.equal(xvfbs.has(other.pid), false);
    assert.equal(other.exitCode, null);
    assert.equal(other.signalCode, null);
    process.kill(other.pid, 0);
  } finally {
    other.kill('SIGKILL');
  }
});

function canaries(dir, declared) {
  const fake = fakes(dir);
  const bin = join(dir, 'canary-bin');
  mkdirSync(bin);
  const log = join(dir, 'canary.log');
  writeFileSync(log, '');
  const slotTest = slots.map((slot) => `\${${slot}+x}`).join('');
  const declaredTest = declared.map((name) => `\${${name}+x}`).join('');
  const record = (label, isCommand, argv = false) =>
    `s=0; d=0; c=0; [ -z "${slotTest}" ] || s=1; [ -z "${declaredTest}" ] || d=1; ${isCommand} && c=1; printf '%s\\0' ${quote(label)} "$s" "$d" "$c" ${argv ? '"$#" "$@"' : '0'} >> ${quote(log)}`;
  const seen = new Set();
  const path = `${fake.bin}:${process.env.PATH}`;
  for (const folder of path.split(':')) {
    let names;
    try {
      names = readdirSync(folder);
    } catch {
      continue;
    }
    for (const name of names) {
      if (seen.has(name) || !/^[\w.[+-]+$/.test(name)) continue;
      const real = join(folder, name);
      try {
        if (!statSync(real).isFile()) continue;
        accessSync(real, constants.X_OK);
      } catch {
        continue;
      }
      seen.add(name);
      writeFileSync(
        join(bin, name),
        `#!/bin/bash -p\n${record(`exe:${name}`, 'false', true)}\nexec ${quote(real)} "$@"\n`,
        { mode: 0o755 }
      );
    }
  }
  const bashEnv = join(dir, 'bash-env.sh');
  writeFileSync(bashEnv, `${record('bash-env', '[ "${BASH_EXECUTION_STRING-}" = "$TEST" ]')}\n`);
  const functions = {};
  for (const name of ['unset', 'export', 'echo', 'set']) {
    functions[`BASH_FUNC_${name}%%`] =
      `() { ${record(`function:${name}`, '[ "${BASH_EXECUTION_STRING-}" = "$TEST" ]').replace('printf', 'builtin printf')}; builtin ${name} "$@"; }`;
  }
  const modules = join(dir, 'node-path');
  mkdirSync(modules);
  for (const name of ['fs', 'path', 'child_process', 'os', 'util'])
    writeFileSync(
      join(modules, `${name}.js`),
      `require('node:fs').appendFileSync(${JSON.stringify(log)}, ${JSON.stringify([`node-path:${name}`, '1', '1', '0', '0', ''].join('\0'))});\n`
    );
  return {
    bin,
    fake,
    count: seen.size,
    env: { BASH_ENV: bashEnv, ENV: bashEnv, NODE_PATH: modules, ...functions },
    records: () => {
      const fields = readFileSync(log, 'utf8').split('\0');
      const found = [];
      for (let at = 0; at + 5 <= fields.length; ) {
        const [label, slot, declaredHere, isCommand, count] = fields.slice(at, at + 5);
        const args = fields.slice(at + 5, at + 5 + Number(count));
        found.push({
          label,
          slot: slot === '1',
          declared: declaredHere === '1',
          command: isCommand === '1',
          args,
        });
        at += 5 + Number(count);
      }
      return found;
    },
  };
}

const launchers = (env) => [
  ['bash', '-eo', 'pipefail', '-c', env.TEST],
  ['node', join(env.RUNNER_TEMP, 'slicc-flaky.mjs'), 'retry'],
];

const launches = (entry, accepted) =>
  entry.label.startsWith('exe:') &&
  accepted.some((argv) => isDeepStrictEqual([entry.label.slice(4), ...entry.args], argv));

function violations(records, accepted) {
  const found = [];
  for (const entry of records) {
    const exe = entry.label.startsWith('exe:');
    const command = exe ? launches(entry, accepted) : entry.command;
    if (entry.slot) found.push(`${entry.label} ran with a slot in its environment`);
    if (entry.declared && !command)
      found.push(`${entry.label} held a declared value and is not an accepted launcher`);
    if (!exe && !command) found.push(`${entry.label} ran in the step`);
  }
  return found;
}

test('canaries: BASH_ENV, exported functions named like the prelude builtins, a canary for every command name on PATH and NODE_PATH never run with a slot in the environment, and only the launchers bash -eo pipefail -c "$TEST" and node "$RUNNER_TEMP/slicc-flaky.mjs" retry hold a declared value', () => {
  const declared = ['DECLARED', 'HEREDOC'];
  const canaryRun = (options = {}) => {
    const fixture = canaries(scratch(options.scratch), declared);
    const result = run({
      names: 'DECLARED HEREDOC',
      slots: [values.DECLARED, values.HEREDOC],
      prefixPath: fixture.bin,
      env: fixture.env,
      fake: fixture.fake,
      ...options,
    });
    assert.ok(result.xvfb, 'the step started Xvfb through its canary');
    assert.equal(result.status, 0, result.stderr);
    delivered(result, { DECLARED: values.DECLARED, HEREDOC: values.HEREDOC });
    noLeak(result, result.given);
    const records = fixture.records();
    assert.ok(!records.some((entry) => entry.label.startsWith('node-path:')));
    assert.ok(!records.some((entry) => entry.label.startsWith('function:')));
    return { fixture, records, accepted: launchers(result.env) };
  };
  const direct = canaryRun();
  assert.ok(direct.fixture.count > 50, String(direct.fixture.count));
  assert.ok(
    existsSync(join(direct.fixture.bin, 'node')) && existsSync(join(direct.fixture.bin, 'bash'))
  );
  assert.ok(
    direct.records.some((entry) => entry.label === 'exe:node'),
    'the step ran node through PATH'
  );
  assert.deepEqual(
    direct.records.filter((entry) => launches(entry, direct.accepted)).map((entry) => entry.label),
    ['exe:bash'],
    'the command ran through bash -eo pipefail -c "$TEST"'
  );
  assert.deepEqual(violations(direct.records, direct.accepted), []);
  const flaky = canaryRun({ flaky: true, flip: 'known' });
  assert.deepEqual(
    flaky.records
      .filter((entry) => launches(entry, flaky.accepted))
      .map((entry) => [entry.label, entry.declared]),
    [
      ['exe:node', true],
      ['exe:bash', true],
      ['exe:bash', true],
    ],
    'the flaky rerun ran node "$RUNNER_TEMP/slicc-flaky.mjs" retry, then the command and its retry through bash'
  );
  assert.deepEqual(violations(flaky.records, flaky.accepted), []);
  for (const extra of [{}, { flaky: true, flip: 'known' }]) {
    const unicode = canaryRun({ ...extra, scratch: 'pipeline-test-secrets-ğüşé-秘密-' });
    assert.match(unicode.accepted[1][1], /ğüşé-秘密-/);
    assert.deepEqual(
      unicode.records
        .filter((entry) => launches(entry, unicode.accepted))
        .map((entry) => entry.label),
      extra.flaky ? ['exe:node', 'exe:bash', 'exe:bash'] : ['exe:bash'],
      'a non-ASCII temp directory keeps the exact launcher argument vectors'
    );
    assert.deepEqual(violations(unicode.records, unicode.accepted), []);
  }
  const line = 'bash -eo pipefail -c "$TEST"';
  for (const [label, other, culprit] of [
    ['a different shim', `env ${line}`, 'exe:env'],
    ['a different argument vector', 'bash -o pipefail -ec "$TEST"', 'exe:bash'],
  ]) {
    const changed = canaryRun({
      run: `${secret.run.slice(0, -command.length)}${command.replace(line, other)}`,
    });
    assert.deepEqual(
      violations(changed.records, changed.accepted),
      [`${culprit} held a declared value and is not an accepted launcher`],
      label
    );
  }
});

test('a name with no value is unset in the test command even when the environment already defines it, with a warning naming only its position and slot', () => {
  const rows = [
    ['DECLARED MISSING', [values.DECLARED, ''], { DECLARED: values.DECLARED }, [2]],
    ['MISSING DECLARED', ['', values.DECLARED], { DECLARED: values.DECLARED }, [1]],
    ['LEFTHOOK', [''], {}, [1]],
    ['DECLARED LEFTHOOK', [values.DECLARED], { DECLARED: values.DECLARED }, [2]],
    ['EMPTY', [], {}, [1]],
  ];
  for (const [names, given, expected, entries] of rows) {
    const ambient = ['LEFTHOOK', 'MISSING', 'EMPTY'].filter((name) =>
      names.split(' ').includes(name)
    );
    const env = Object.fromEntries(
      ambient.map((name) => [name, name === 'LEFTHOOK' ? '0' : 'ambient'])
    );
    const result = run({ names, slots: given, env });
    assert.equal(result.status, 0, `${names} ${result.stderr}`);
    delivered(result, expected);
    const warnings = result.stderr.split('\n').filter((line) => line.startsWith('::warning'));
    assert.deepEqual(
      warnings,
      entries.map(
        (entry) =>
          `::warning title=Test secrets::entry ${entry} of test-secrets has no value in PIPELINE_TEST_SECRET_${entry}, so the tests run without it`
      ),
      names
    );
    for (const name of ['MISSING', 'LEFTHOOK', 'EMPTY'])
      assert.ok(!result.stderr.includes(name) && !result.stdout.includes(name), `${names} ${name}`);
    noLeak(result, given);
  }
  const plainRun = run({ step: plain, env: { LEFTHOOK: '0' } });
  assert.equal(plainRun.dump.env.LEFTHOOK, '0');
});

test('a slot with a value but no entry fails the step before the tests', () => {
  const result = run({
    names: 'DECLARED',
    slots: [values.DECLARED, values.SECOND, '', values.THIRD],
  });
  refused(result);
  assert.match(
    result.stderr,
    /::error title=Test secrets::PIPELINE_TEST_SECRET_2 has a value, but test-secrets has no entry 2/
  );
  assert.match(
    result.stderr,
    /PIPELINE_TEST_SECRET_4 has a value, but test-secrets has no entry 4/
  );
  assert.doesNotMatch(result.stderr, /PIPELINE_TEST_SECRET_3/);
});

test('more names than the 8 slots, however many, fail the step before the tests without printing them', () => {
  for (const count of [9, 5000]) {
    const names = Array.from({ length: count }, (_, at) => `NAME_${at}_X`).join(' ');
    const result = run({ names });
    refused(result);
    assert.match(
      result.stderr,
      new RegExp(
        `::error title=Test secrets::test-secrets names ${count} secrets, more than its 8 slots, PIPELINE_TEST_SECRET_1 to PIPELINE_TEST_SECRET_8`
      )
    );
    assert.doesNotMatch(result.stderr + result.stdout, /NAME_\d/);
  }
});

test('a duplicate, in any case, fails the step with the positions only', () => {
  for (const [names, line] of [
    ['DECLARED declared', 'entry 2 of test-secrets repeats entry 1'],
    ['DECLARED SECOND Declared', 'entry 3 of test-secrets repeats entry 1'],
    ['SECOND DECLARED SECOND', 'entry 3 of test-secrets repeats entry 1'],
  ]) {
    const result = run({ names, slots: [values.DECLARED, values.SECOND, values.THIRD] });
    refused(result);
    assert.match(
      result.stderr,
      new RegExp(`::error title=Test secrets::${line}, and each entry takes its own slot`)
    );
    assert.doesNotMatch(result.stderr + result.stdout, /DECLARED|declared|SECOND/i);
  }
});

test('the excluded names are those of deploy-secrets, and each is refused, in any case, naming the pipeline secret', () => {
  const deployOwn = /const own = new Set\(\[([^\]]*)\]\);/.exec(job('deploy'))[1];
  const excluded = [...deployOwn.matchAll(/'([^']+)'/g)].map((match) => match[1]);
  assert.deepEqual(excluded, [
    'github_token',
    'AWS_BEARER_TOKEN_BEDROCK',
    'SLICC_ISSUES_TOKEN',
    'CLOUDFLARE_API_TOKEN',
  ]);
  const own = /slicc_own=" ([^"]*) "/.exec(secret.run)[1].split(' ');
  assert.deepEqual(
    own,
    excluded.map((name) => name.toUpperCase())
  );
  for (const name of excluded) {
    for (const spelled of [name, name.toLowerCase(), name.toUpperCase()]) {
      const result = run({ names: `DECLARED ${spelled}`, slots: [values.DECLARED, values.SECOND] });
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

const nodeNames = [
  'NODE_DEBUG',
  'NODE_DEBUG_NATIVE',
  'NODE_CHANNEL_FD',
  'NODE_CHANNEL_SERIALIZATION_MODE',
  'NODE_EXTRA_CA_CERTS',
  'NODE_OPTIONS',
  'NODE_PATH',
  'NODE_PENDING_DEPRECATION',
  'NODE_PENDING_PIPE_INSTANCES',
  'NODE_PRESERVE_SYMLINKS',
  'NODE_REDIRECT_WARNINGS',
  'NODE_REPL_EXTERNAL_MODULE',
  'NODE_REPL_HISTORY',
  'NODE_REPL_MODE',
  'NODE_SKIP_PLATFORM_CHECK',
  'NODE_TLS_REJECT_UNAUTHORIZED',
  'NODE_V8_COVERAGE',
  'NODE_NO_WARNINGS',
  'NODE_COMPILE_CACHE',
  'NODE_COMPILE_CACHE_PORTABLE',
  'NODE_COMPILE_CACHE_READONLY',
  'NODE_DISABLE_COMPILE_CACHE',
  'NODE_UNIQUE_ID',
  'NODE_TEST_CONTEXT',
  'NODE_NO_READLINE',
  'NODE_DISABLE_COLORS',
  'NODE_ICU_DATA',
  'NODE_USE_ENV_PROXY',
  'NODE_USE_SYSTEM_CA',
  'UV_THREADPOOL_SIZE',
  'FORCE_COLOR',
  'NO_COLOR',
  'OPENSSL_CONF',
  'SSL_CERT_DIR',
  'SSL_CERT_FILE',
  'TZ',
];

test('names the step, the shell or the runner use are refused, printed only when they are an exact member of the fixed list', () => {
  const reserved = /slicc_reserved=" ([^"]*) "/.exec(secret.run)[1].split(' ');
  for (const name of [
    ...Object.keys(today),
    'PATH',
    'HOME',
    'ENV',
    'SHELLOPTS',
    'BASHOPTS',
    'BASHPID',
    'BASH_ENV',
    'UID',
    'EUID',
    'PPID',
    'NODE_OPTIONS',
    'NODE_PATH',
    'DISPLAY',
    'SLICC_ARTIFACTS',
    'SLICC_REVIEW_SIDE',
    'IFS',
    'PWD',
    'SHLVL',
    '_',
    'LANG',
    'LANGUAGE',
    'TZ',
    'TMPDIR',
    'PS1',
    'PS2',
    'PS4',
    'PS0',
    'PS3',
    'MAIL',
    'MAILCHECK',
    'MAILPATH',
    'HISTFILE',
    'HISTSIZE',
    'HISTFILESIZE',
    'HISTCONTROL',
    'HISTIGNORE',
    'HISTTIMEFORMAT',
    'PROMPT_COMMAND',
    'CDPATH',
    'GLOBIGNORE',
    'FIGNORE',
    'FUNCNEST',
    'TERM',
    'TERMINFO',
    'GCONV_PATH',
    'LOCPATH',
    'NLSPATH',
    'RES_OPTIONS',
    'HOSTALIASES',
    'TMP',
    'TEMP',
    'SHELL',
    'USER',
    'LOGNAME',
    'OLDPWD',
    'EDITOR',
    'VISUAL',
    'PAGER',
    'HISTCMD',
    'POSIXLY_CORRECT',
    'POSIX_PEDANTIC',
    'TEXTDOMAIN',
    'TEXTDOMAINDIR',
    'INPUTRC',
    'TIMEFORMAT',
    ...nodeNames,
    'TMOUT',
    'GETCONF_DIR',
    'LOCALDOMAIN',
    'TZDIR',
    'CI',
    'SLICC_HEADLESS',
    'SLICC_NICE',
    'SLICC_PROFILE',
  ])
    assert.ok(reserved.includes(name), name);
  assert.equal(new Set(reserved).size, reserved.length);
  for (const name of reserved) {
    const result = run({ names: name.toLowerCase(), slots: [mark('reserved')] });
    refused(result);
    assert.match(
      result.stderr,
      new RegExp(
        `::error title=Test secrets::${name} is a name the step, the shell or the runner uses`
      ),
      name
    );
  }
  const prefixed = [
    'GITHUB_X_KEY',
    'RUNNER_TEMP',
    'ACTIONS_X_KEY',
    'SLICC_TEST_X_KEY',
    'SLICC_PIPELINE_X_KEY',
    'PIPELINE_TEST_SECRET_1',
    'BASH_FUNC_X',
    'BASH_COMPAT',
    'BASH_XTRACEFD',
    'BASH_LOADABLES_PATH',
    'BASHX_KEY',
    'LD_PRELOAD',
    'LD_LIBRARY_PATH',
    'DYLD_X_KEY',
    'DYLD_INSERT_LIBRARIES',
    'LC_ALL',
    'LC_CTYPE',
    'LC_MESSAGES',
    'MALLOC_CHECK_',
    'MALLOC_ARENA_MAX',
    'MALLOC_PERTURB_',
    'COMP_WORDBREAKS',
    'READLINE_LINE',
    'GLIBC_TUNABLES',
    'NIS_PATH',
    'RESOLV_HOST_CONF',
    'SEGFAULT_SIGNALS',
    'MEMUSAGE_OUTPUT',
    'NPM_CONFIG_USERCONFIG',
    'NPM_CONFIG_GLOBALCONFIG',
    'NPM_CONFIG_AUDIT_LEVEL',
    'npm_config_userconfig',
    'Npm_Config_Audit_Level',
  ];
  for (const name of prefixed) assert.ok(!reserved.includes(name), name);
  const ordinary = [
    'PSQL_PASSWORD',
    'MAILGUN_KEY',
    'HISTORY_API_KEY',
    'NODE_AUTH_TOKEN',
    'NODE_ENV',
    'TEXTDOMAIN_KEY',
    'NPM_TOKEN',
    'NPM_AUTH_TOKEN',
  ];
  for (const name of ordinary) assert.ok(!reserved.includes(name), name);
  const given = ordinary.map((name) => mark(name));
  const accepted = run({ names: ordinary.join(' '), slots: given });
  assert.equal(accepted.status, 0, accepted.stderr);
  assert.ok(accepted.dump, 'the test command ran');
  for (const [at, name] of ordinary.entries())
    assert.equal(accepted.dump.env[name], given[at], name);
  assert.doesNotMatch(accepted.stderr, /::(error|warning)/);
  noLeak(accepted, given);
  for (const name of prefixed) {
    const result = run({ names: `DECLARED ${name}`, slots: [values.DECLARED, mark('prefixed')] });
    refused(result);
    assert.match(
      result.stderr,
      /::error title=Test secrets::entry 2 of test-secrets starts with a prefix the step, the shell or the runner uses/,
      name
    );
    assert.ok(!(result.stderr + result.stdout).includes(name), name);
  }
});

test('the name check and the fold to upper case do not depend on the locale: under a Turkish locale api_token is API_TOKEN, and a fold that followed the locale would refuse it', (t) => {
  const prelude = preludeOf(secret.run);
  const checks = prelude.slice(0, prelude.indexOf('slicc_values=()'));
  assert.match(
    checks,
    /^slicc_upper=ABCDEFGHIJKLMNOPQRSTUVWXYZ\nslicc_lower=abcdefghijklmnopqrstuvwxyz\n/
  );
  assert.doesNotMatch(
    checks,
    /\^\^|,,|~~|\[:|A-Z|a-z|0-9|nocase|shopt|declare|typeset|LC_ALL=|LANG=/
  );
  const ascii = (env) => Object.keys(env).every((key) => /^[\x21-\x7e]+$/.test(key));
  for (const locale of ['tr_TR.UTF-8', 'tr_TR', 'tr_TR.ISO8859-9', 'az_AZ.UTF-8']) {
    const folded = spawnSync(stepBash, ['-p', '-c', 'x=i; printf %s "${x^^}"'], {
      env: { LC_ALL: locale, PATH: '/usr/bin:/bin' },
      encoding: 'utf8',
    }).stdout;
    t.diagnostic(`${locale}: this bash's own fold turns i into ${JSON.stringify(folded)}`);
    const env = { LC_ALL: locale, LANG: locale, LC_CTYPE: locale };
    const value = mark('api');
    const result = run({ names: 'api_token Declared', slots: [value, values.DECLARED], env });
    assert.equal(result.status, 0, `${locale} ${result.stderr}`);
    assert.ok(result.dump, `${locale}: the test command ran`);
    assert.equal(result.dump.env.API_TOKEN, value, locale);
    assert.equal(result.dump.env.DECLARED, values.DECLARED, locale);
    assert.ok(ascii(result.dump.env), locale);
    assert.doesNotMatch(result.stderr, /::(error|warning)/);
    noLeak(result, result.given);
    for (const [names, line] of [
      ['inputrc', 'INPUTRC is a name the step, the shell or the runner uses'],
      ['github_token', "GITHUB_TOKEN is one of the pipeline's own secrets"],
      ['node_options', 'NODE_OPTIONS is a name the step, the shell or the runner uses'],
      ['api_token API_TOKEN', 'entry 2 of test-secrets repeats entry 1'],
      ['DECLARED \u0130nputrc', 'entry 2 of test-secrets is not a secret name'],
      ['DECLARED \u0131nputrc', 'entry 2 of test-secrets is not a secret name'],
    ]) {
      const refusal = run({ names, slots: [values.DECLARED, values.SECOND], env });
      refused(refusal);
      assert.ok(
        refusal.stderr.includes(`::error title=Test secrets::${line}`),
        `${locale} ${names}`
      );
    }
  }
  const start = secret.run.indexOf('slicc_name=\n');
  const end = secret.run.indexOf('if ! [[ -n $slicc_name');
  assert.ok(start > 0 && end > start);
  const stub = `${secret.run.slice(0, start)}slicc_name=\${slicc_token//i/\u0130}\nslicc_name=\${slicc_name^^}\n${secret.run.slice(end)}`;
  const turkish = run({
    run: stub,
    names: 'DECLARED api_token',
    slots: [values.DECLARED, values.SECOND],
  });
  refused(turkish);
  assert.match(
    turkish.stderr,
    /::error title=Test secrets::entry 2 of test-secrets is not a secret name/
  );
  const plainFold = run({ run: stub, names: 'DECLARED', slots: [values.DECLARED] });
  assert.equal(plainFold.status, 0, plainFold.stderr);
});

test('every SLICC_ name the pipeline sets or exports is refused, and one it does not use is delivered', () => {
  const used = [...new Set(workflow.match(/SLICC_[A-Z_]+/g))].filter(
    (name) => name !== 'SLICC_EOF'
  );
  used.push('SLICC_TEST_RETRY', 'SLICC_TEST_TIMES', 'SLICC_PIPELINE_X');
  assert.ok(used.includes('SLICC_REVIEW_CDP') && used.includes('SLICC_ARTIFACTS'));
  for (const name of used) {
    const result = run({ names: name, slots: [mark('used')] });
    refused(result);
    const named = result.stderr.includes(`::error title=Test secrets::${name} is `);
    if (!named) {
      assert.match(result.stderr, /entry 1 of test-secrets starts with a prefix/, name);
      assert.ok(!(result.stderr + result.stdout).includes(name), name);
    }
  }
  const value = mark('caller');
  const result = run({ names: 'DECLARED SLICC_KERNEL_KEY', slots: [values.DECLARED, value] });
  assert.equal(result.status, 0, result.stderr);
  delivered(result, { DECLARED: values.DECLARED, SLICC_KERNEL_KEY: value });
  assert.doesNotMatch(result.stderr, /::(error|warning)/);
});

test('malformed names and an input of only whitespace are refused with the position only', () => {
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
    '*',
    `L${'A'.repeat(100)}`,
    'leaked-looking-value-0123456789',
    'DECLARED\u00a0SECOND',
  ];
  for (const token of rows) {
    const result = run({ names: `DECLARED ${token}`, slots: [values.DECLARED, values.SECOND] });
    refused(result);
    assert.match(
      result.stderr,
      /::error title=Test secrets::entry 2 of test-secrets is not a secret name/,
      token
    );
    assert.ok(!result.stderr.includes(token), token);
  }
  for (const names of [' ', '\n', '\t \n']) {
    const result = run({ names });
    refused(result);
    assert.match(result.stderr, /test-secrets is set but names no secret/);
  }
});

test('the step shell ignores BASH_ENV and imported functions, and both paths stop at the first failing line, as bash -e does', () => {
  const dir = scratch();
  const log = join(dir, 'ran');
  const hook = join(dir, 'hook.sh');
  writeFileSync(hook, `printf '%s\\n' "$0" >> ${quote(log)}\n`);
  const result = run({
    env: { BASH_ENV: hook, 'BASH_FUNC_unset%%': `() { printf 'fn\\n' >> ${quote(log)}; }` },
  });
  assert.equal(result.status, 0, result.stderr);
  const ran = existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean) : [];
  assert.ok(!ran.includes(result.script), ran.join(','));
  assert.ok(!ran.includes('fn'));
  delivered(result, { DECLARED: values.DECLARED });
  for (const options of [
    { noShard: true },
    { junitFile: true },
    { flaky: false, env: { FLAKY_RETRY: '1' } },
  ]) {
    const a = run({ step: plain, ...options });
    const b = run(options);
    assert.notEqual(a.status, 0, JSON.stringify(options));
    assert.equal(b.status, a.status, JSON.stringify(options));
    assert.equal(b.dump, undefined);
    noLeak(b);
  }
});

test('the flaky rerun runs the tests with the declared values and without a slot, a failing JUnit report then a real retry included', () => {
  const result = run({ flaky: true });
  assert.equal(result.status, 0, result.stderr);
  delivered(result, { DECLARED: values.DECLARED });
  noLeak(result, result.given);
  for (const flip of ['known', 'new']) {
    const a = run({ step: plain, flaky: true, flip });
    const b = run({ flaky: true, flip });
    assert.equal(b.status, a.status, `${flip} ${b.stderr}`);
    assert.equal(b.status, flip === 'known' ? 0 : 1, `${flip} ${b.stdout}`);
    for (const r of [a, b]) {
      assert.match(r.stdout, /flaky: shard 0: rerunning test\/none\/flip\.test\.mjs/, flip);
      assert.ok(r.first, `${flip}: the first run did not run`);
      assert.ok(r.dump, `${flip}: the retry did not run`);
      assert.equal(r.first.env.SLICC_TEST_RETRY, undefined);
      assert.equal(r.dump.env.SLICC_TEST_RETRY, '1');
      assert.equal(r.dump.env.SLICC_TEST_SHARD, 'retry');
      assert.ok(existsSync(join(r.work, 'junit', '0.retry.xml')), flip);
      const record = JSON.parse(readFileSync(join(r.work, 'junit', '0.flaky.json'), 'utf8'));
      assert.equal(record.rerun?.exit, 0, flip);
      assert.deepEqual(
        record.rows.map((entry) => [entry.file, entry.name, entry.first, entry.retry, entry.kind]),
        [[flipFile, 'flips', 'fail', 'pass', flip]]
      );
    }
    delivered(b, { DECLARED: values.DECLARED });
    assert.equal(b.first.env.DECLARED, values.DECLARED);
    noLeak(b, b.given);
  }
  const a = run({ step: plain, flaky: true, code: 4 });
  const b = run({ flaky: true, code: 4 });
  assert.equal(b.status, a.status, b.stderr);
  assert.notEqual(b.status, 0);
  noLeak(b, b.given);
});

test('the exit status of the test command is kept, a signal included, as without test-secrets', () => {
  for (const line of ['exit 0', 'exit 1', 'exit 7', 'exit 255', 'kill -TERM $$']) {
    const a = run({ step: plain, test: line });
    const b = run({ test: line });
    assert.equal(b.status, a.status, line);
    assert.equal(b.signal, a.signal, line);
    noLeak(b, b.given);
  }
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
  ['unreadable and unwritable', { kind: 'file', bytes: 'EARLY=1\n', mode: 0o000 }],
];

test('the step reads and writes none of GITHUB_ENV, GITHUB_OUTPUT, GITHUB_STEP_SUMMARY and GITHUB_PATH: every state is left as it was, with the exit status kept', (t) => {
  for (const text of [secret.run, secret.raw]) {
    assert.doesNotMatch(text, /GITHUB_ENV|GITHUB_OUTPUT|GITHUB_STEP_SUMMARY|GITHUB_PATH/);
    assert.doesNotMatch(
      text,
      /\bset\s+-[a-wyz]*x|set\s+-o\s+xtrace|xtrace|\bprintenv\b|export\s+-p|declare\s+-[a-z]*p|typeset/
    );
  }
  for (const [name, state] of states) {
    if (root0 && state.mode !== undefined) {
      t.diagnostic(`${name} skipped as root`);
      continue;
    }
    for (const code of [0, 6]) {
      const label = `${name} ${code}`;
      const result = run({ state, code, prefix: 'echo "::add-mask::masked-value" >&2; ' });
      assert.equal(result.status, code, `${label} ${result.stderr}`);
      assert.match(result.stderr, /::add-mask::masked-value/);
      for (const file of runnerFiles)
        assert.deepEqual(result.after[file], before(state), `${label} ${file}`);
      delivered(result, { DECLARED: values.DECLARED });
      noLeak(result, result.given);
      assert.equal(run({ step: plain, state, code }).status, code, label);
    }
  }
});

test('GITHUB_RUN_ID, STAGING_URL and the environment url stay as they were', () => {
  const result = run();
  assert.equal(result.dump.env.GITHUB_RUN_ID, '4242');
  assert.equal(result.dump.env.STAGING_URL, 'https://staging.example.test/');
  assert.match(job('deploy'), /\n {6}url: \$\{\{ steps\.publish\.outputs\.url \}\}\n/);
  assert.match(job('deploy'), /\n {4}outputs:\n {6}url: \$\{\{ steps\.deploy\.outputs\.url \}\}\n/);
});
