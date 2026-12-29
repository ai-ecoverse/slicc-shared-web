import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { devNull, tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { crc32, deflateRawSync } from 'node:zlib';
import { commit, commitAll, initFixtureRepo } from '@ai-ecoverse/slicc-shared-web/testing';

const root = fileURLToPath(new URL('../..', import.meta.url));
const text = readFileSync(join(root, '.github/workflows/pipeline.yml'), 'utf8');
const dirs = [];
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function job(name) {
  const start = text.indexOf(`\n  ${name}:\n`);
  assert.ok(start >= 0, `no ${name} job`);
  const next = text.slice(start + 1).search(/\n {2}[a-z-]+:\n/);
  return text.slice(start, next < 0 ? undefined : start + 1 + next);
}

function step(jobName, marker) {
  const found = job(jobName)
    .split(/\n(?= {6}- )/)
    .slice(1)
    .find((body) => body.includes(marker));
  assert.ok(found, `no step with ${marker} in ${jobName}`);
  const lines = found.split('\n');
  const at = lines.findIndex((line) => /^ {8}run: /.test(line));
  if (lines[at].trim() !== 'run: |') return lines[at].trim().slice('run: '.length);
  const body = [];
  for (const line of lines.slice(at + 1)) {
    if (line.trim() && !line.startsWith('          ')) break;
    body.push(line.slice(10));
  }
  return body.join('\n');
}

const sh = (script, cwd, env) =>
  new Promise((resolve) => {
    const child = spawn('bash', ['-eo', 'pipefail', '-c', script], { cwd, env });
    let out = '';
    child.stdout.on('data', (chunk) => {
      out += chunk;
    });
    child.stderr.on('data', (chunk) => {
      out += chunk;
    });
    child.on('close', (status) => resolve({ status, out }));
  });

const base = () => ({
  PATH: process.env.PATH,
  HOME: process.env.HOME,
  GIT_CONFIG_GLOBAL: devNull,
  GIT_CONFIG_NOSYSTEM: '1',
});

let api;
let server;
before(async () => {
  server = createServer((req, res) => {
    let data = '';
    req.on('data', (chunk) => {
      data += chunk;
    });
    req.on('end', () => {
      const url = new URL(req.url, 'http://x');
      const call = {
        method: req.method,
        path: url.pathname,
        query: url.search,
        body: data ? JSON.parse(data) : undefined,
      };
      api.calls.push(call);
      const [status, answer] = api.answer(call);
      const raw = Buffer.isBuffer(answer);
      res.writeHead(status, { 'content-type': raw ? 'application/zip' : 'application/json' });
      res.end(raw ? answer : JSON.stringify(answer ?? {}));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
});
after(() => server.close());

function github({ issues = [], refuse = false, artifacts = [] } = {}) {
  const state = {
    issues: issues.map((issue) => ({ labels: [], state: 'open', ...issue })),
    calls: [],
  };
  state.answer = ({ method, path, query, body }) => {
    if (refuse) return [403, { message: 'Resource not accessible by integration' }];
    if (method === 'GET' && path === '/repos/o/r/actions/runs/42/artifacts')
      return [200, { artifacts: artifacts.map(({ zip: _, ...artifact }) => artifact) }];
    const archive = /^\/repos\/o\/r\/actions\/artifacts\/(\d+)\/zip$/.exec(path);
    const stored = archive && artifacts.find((artifact) => artifact.id === Number(archive[1]));
    if (method === 'GET' && stored) return [200, stored.zip];
    const issue = /^\/repos\/o\/r\/issues\/(\d+)/.exec(path);
    const found = issue && state.issues.find((entry) => entry.number === Number(issue[1]));
    if (method === 'GET' && path === '/repos/o/r/issues') {
      const open = new URLSearchParams(query).get('state');
      return [
        200,
        state.issues.filter(
          (entry) =>
            entry.state === open && entry.labels.some((label) => label.name === 'flaky-test')
        ),
      ];
    }
    if (method === 'POST' && path === '/repos/o/r/issues') {
      const created = {
        number: 100 + state.issues.length,
        title: body.title,
        body: body.body,
        state: 'open',
        labels: body.labels.map((name) => ({ name })),
      };
      state.issues.push(created);
      return [201, created];
    }
    if (method === 'POST' && path.endsWith('/comments')) return [201, { id: 1 }];
    if (method === 'POST' && path === '/repos/o/r/labels') return [201, {}];
    if (found && method === 'PATCH') {
      Object.assign(found, body);
      return [200, found];
    }
    return [404, { message: 'Not Found' }];
  };
  api = state;
  return state;
}

const url = () => `http://127.0.0.1:${server.address().port}`;
const id = (file, name) =>
  createHash('sha256').update(`${file}\u0000${name}`).digest('hex').slice(0, 16);
const retried = "process.env.SLICC_TEST_RETRY === '1'";
const FIXTURES = {
  flip: `import assert from 'node:assert/strict';\nimport { test } from 'node:test';\ntest('flips on its first try', () => assert.ok(${retried}, 'the first try fails'));\n`,
  steady: "import { test } from 'node:test';\ntest('passes', () => {});\n",
  skips: `import { test } from 'node:test';\ntest('skips on retry', { skip: ${retried} }, () => { throw new Error('first'); });\n`,
  cancels: `import { before, describe, it } from 'node:test';\ndescribe('cancels on retry', () => {\n  before(() => { if (${retried}) throw new Error('hook'); });\n  it('runs', () => { if (!(${retried})) throw new Error('first'); });\n});\n`,
  empty: `import { test } from 'node:test';\nif (!(${retried})) test('registers nothing on retry', () => { throw new Error('first'); });\n`,
  order: `import assert from 'node:assert/strict';\nimport { test } from 'node:test';\nlet written = false;\ntest('writes', () => {\n  written = true;\n});\ntest('reads', () => assert.ok(written, 'nothing written'));\n`,
  loads: `import { readFileSync } from 'node:fs';\nimport { test } from 'node:test';\nif (!(${retried})) readFileSync('absent.wasm');\ntest('a program WebSocket goes through the Tailscale exit to a tailnet peer', () => {});\ntest('after a program closes its WebSocket to a tailnet peer, its own close code still arrives', () => {});\n`,
  'loads-fails': `import { test } from 'node:test';\nif (!(${retried})) throw new Error('first');\ntest('passes', () => {});\ntest('fails on retry', () => { throw new Error('second'); });\n`,
  'loads-skips': `import { test } from 'node:test';\nif (!(${retried})) throw new Error('first');\ntest('skips', { skip: true }, () => {});\n`,
  'loads-later': `import { test } from 'node:test';\nif (process.env.GITHUB_RUN_ATTEMPT === '1') throw new Error('absent.wasm');\ntest('passes', () => {});\n`,
  'skips-later': `import { test } from 'node:test';\nif (process.env.GITHUB_RUN_ATTEMPT === '1') throw new Error('absent.wasm');\ntest('skips', { skip: true }, () => {});\n`,
  half: `import { test } from 'node:test';\ntest('passes', () => {});\ntest('fails', () => { throw new Error('always'); });\n`,
  skipped: `import { test } from 'node:test';\ntest('skips', { skip: true }, () => {});\n`,
  vanishes: `import { test } from 'node:test';\nif (!(${retried})) test('is gone on retry', () => { throw new Error('first'); });\ntest('stays', () => {});\n`,
  parent: `import { test } from 'node:test';\ntest('parent', async (t) => {\n  if (!(${retried})) throw new Error('first');\n  await t.test('sub 1', () => {});\n  await t.test('sub 2', () => {});\n});\n`,
  'parent-fails': `import { test } from 'node:test';\ntest('parent', async (t) => {\n  if (!(${retried})) throw new Error('first');\n  await t.test('sub 1', () => {});\n  await t.test('sub 2', () => { throw new Error('second'); });\n});\n`,
  'parent-skips': `import { test } from 'node:test';\ntest('parent', async (t) => {\n  if (!(${retried})) throw new Error('first');\n  await t.test('sub 1', () => {});\n  await t.test('sub 2', { skip: true }, () => {});\n});\n`,
  'parent-late': `import { test } from 'node:test';\ntest('parent', async (t) => {\n  if (!(${retried})) throw new Error('first');\n  await t.test('sub 1', () => {});\n  throw new Error('late');\n});\n`,
  'parent-gone': `import { test } from 'node:test';\ntest('parent', async (t) => {\n  if (!(${retried})) await t.test('sub', () => { throw new Error('first'); });\n  else await t.test('sub 2', () => {});\n});\n`,
  slow: `import { test } from 'node:test';\ntest('hangs on retry', async () => {\n  if (!(${retried})) throw new Error('first');\n  await new Promise((resolve) => setTimeout(resolve, 60000));\n});\n`,
};

const testFiles = (dir) =>
  readdirSync(join(dir, 'test/integration'))
    .sort()
    .map((name) => `test/integration/${name}`);

function fixture(files) {
  const dir = mkdtempSync(join(tmpdir(), 'slicc-flaky-'));
  dirs.push(dir);
  mkdirSync(join(dir, 'test/integration'), { recursive: true });
  mkdirSync(join(dir, 'node_modules/@ai-ecoverse'), { recursive: true });
  symlinkSync(root, join(dir, 'node_modules/@ai-ecoverse/slicc-shared-web'));
  writeFileSync(join(dir, '.gitignore'), 'node_modules/\njunit/\ntmp/\n');
  for (const [name, fixtureName] of Object.entries(files)) {
    writeFileSync(join(dir, `test/integration/${name}.test.mjs`), FIXTURES[fixtureName]);
  }
  mkdirSync(join(dir, 'tmp'));
  cpSync(join(root, 'bin/slicc-flaky.mjs'), join(dir, 'tmp/slicc-flaky.mjs'));
  initFixtureRepo(dir, { hooks: false });
  commitAll(dir, 'base');
  commit(dir, 'the pull request');
  return dir;
}

async function plan(dir, { event = 'pull_request', baseSha = '' } = {}) {
  const head = await sh('git rev-parse HEAD', dir, base());
  const sha = head.out.trim();
  await sh('git remote add origin "$PWD"', dir, base());
  const output = join(dir, 'tmp/output');
  writeFileSync(output, '');
  const run = await sh(step('plan', 'id: flaky'), dir, {
    ...base(),
    GH_TOKEN: 'token',
    GITHUB_API_URL: url(),
    GITHUB_REPOSITORY: 'o/r',
    GITHUB_EVENT_NAME: event,
    GITHUB_SHA: sha,
    BASE: baseSha,
    SHA: sha,
    GITHUB_OUTPUT: output,
  });
  assert.equal(run.status, 0, run.out);
  const line = readFileSync(output, 'utf8').trim();
  return { flaky: line ? line.slice('flaky='.length) : '', log: run.out, sha };
}

async function shard(
  dir,
  {
    flaky = '',
    retry = 3,
    sha = 'cafe',
    minutes = 20,
    test: command = 'node --test test/integration/*.test.mjs',
    pick = '',
    attempt = 1,
    excuse = false,
  } = {}
) {
  const files = testFiles(dir);
  return sh(step('test', 'name: Integration tests'), dir, {
    ...base(),
    DISPLAY: ':0',
    TEST: command,
    GLOB: 'test/integration/*.test.mjs',
    FILES: files.join('\n'),
    SHARD: '0',
    EXTRA_NODE_OPTIONS: '',
    FLAKY_RETRY: String(retry),
    FLAKY_EXCUSE_FIRST: String(excuse),
    FLAKY: flaky,
    STRICT: '**/*guard*.test.*\n**/*security*.test.*\n',
    SHA: sha,
    TIMEOUT_MINUTES: String(minutes),
    RUNNER_TEMP: join(dir, 'tmp'),
    RUNNER_NAME: 'fixture-runner',
    GITHUB_RUN_ATTEMPT: String(attempt),
    SLICC_TEST_PICK: pick,
  });
}

async function integration(dir, { flaky = '', sha = 'cafe', excuse = false } = {}) {
  const work = join(dir, 'tmp/integration');
  rmSync(work, { recursive: true, force: true });
  mkdirSync(join(work, 'junit'), { recursive: true });
  cpSync(join(dir, 'junit'), join(work, 'junit/junit-0'), { recursive: true });
  const env = {
    ...base(),
    RUNNER_TEMP: join(dir, 'tmp'),
    FLAKY: flaky,
    FLAKY_EXCUSE_FIRST: String(excuse),
    STRICT: '**/*guard*.test.*',
    SHA: sha,
    FILES: JSON.stringify(testFiles(dir)),
  };
  const verdict = await sh(step('integration', 'name: Flaky verdict'), work, env);
  assert.equal(verdict.status, 0, verdict.out);
  return sh(step('integration', 'RESULT'), work, {
    ...env,
    LINT: 'success',
    RESULT: 'success',
    WINDOWS: 'off',
    REQUIRE: 'true',
    VERDICT: join(dir, 'tmp/slicc-flaky/verdict.json'),
  });
}

async function report(
  dir,
  { flaky = '', event = 'pull_request', branch = 'feature', attempt = 1, excuse = false } = {}
) {
  const summary = join(dir, 'tmp/summary.md');
  const run = await sh(step('flaky', 'name: Flaky report'), dir, {
    ...base(),
    RUNNER_TEMP: join(dir, 'tmp'),
    GH_TOKEN: 'token',
    GITHUB_API_URL: url(),
    GITHUB_SERVER_URL: 'https://github.test',
    GITHUB_REPOSITORY: 'o/r',
    GITHUB_RUN_ID: '42',
    GITHUB_RUN_ATTEMPT: String(attempt),
    GITHUB_EVENT_NAME: event,
    GITHUB_HEAD_REF: branch,
    GITHUB_STEP_SUMMARY: summary,
    FLAKY: flaky,
    FLAKY_EXCUSE_FIRST: String(excuse),
    STRICT: '**/*guard*.test.*',
    QUIET: 'probe/**',
    CLOSE_AFTER: '20',
    PR: '9',
    FILES: JSON.stringify(testFiles(dir)),
  });
  assert.equal(run.status, 0, run.out);
  return { log: run.out, summary: readFileSync(summary, 'utf8') };
}

const record = (dir) => JSON.parse(readFileSync(join(dir, 'junit/0.flaky.json'), 'utf8'));
const posted = (state, method, path) =>
  state.calls.filter((call) => call.method === method && call.path === path);

const FLIP = 'test/integration/flip.test.mjs';
const flipKey = id(FLIP, 'flips on its first try');

async function planned(dir, event) {
  const parent = await sh('git rev-parse HEAD^', dir, base());
  return plan(dir, { event, baseSha: parent.out.trim() });
}

function envOf(jobName, marker) {
  const found = job(jobName)
    .split(/\n(?= {6}- )/)
    .filter((body) => body.includes(marker));
  assert.ok(found.length > 0, `no step with ${marker} in ${jobName}`);
  return found.map((body) => /^ {10}FLAKY_EXCUSE_FIRST: (.+)$/m.exec(body)?.[1]);
}

test('flaky-excuse-first is a boolean input that is off by default and reaches the retry, the verdict and the report', () => {
  assert.match(text, /\n {6}flaky-excuse-first:\n {8}type: boolean\n {8}default: false\n/);
  const input = '${{ inputs.flaky-excuse-first }}';
  assert.deepEqual(envOf('test', 'name: Integration tests'), [input, input]);
  assert.deepEqual(envOf('integration', 'name: Flaky verdict'), [input]);
  assert.deepEqual(envOf('flaky', 'name: Flaky report'), [input]);
});

for (const event of ['pull_request', 'merge_group']) {
  test(`with flaky-excuse-first, a first flip passes and is filed as new on ${event}`, async () => {
    const dir = fixture({ flip: 'flip', steady: 'steady' });
    const state = github();
    const { flaky, sha } = await planned(dir, event);
    const run = await shard(dir, { flaky, sha, excuse: true });
    assert.equal(run.status, 0, run.out);
    assert.match(
      run.out,
      /::notice title=Flaky::test\/integration\/flip\.test\.mjs › flips on its first try: first flip, passed on retry\n/
    );
    assert.ok(
      run.out.includes(`flaky: shard 0: PASS, 1 first flip passed on retry (${flipKey})\n`),
      run.out
    );
    const gate = await integration(dir, { flaky, sha, excuse: true });
    assert.equal(gate.status, 0, gate.out);
    assert.ok(
      gate.out.includes(`on exactly one shard, 1 first flip passed on retry (${flipKey})\n`),
      gate.out
    );
    const { summary } = await report(dir, { flaky, event, excuse: true });
    const [created] = posted(state, 'POST', '/repos/o/r/issues');
    assert.equal(created?.body.title, 'flaky: flip.test.mjs › flips on its first try', summary);
    assert.deepEqual(created.body.labels, ['flaky-test', 'new']);
    assert.ok(created.body.body.includes(`Key: \`${flipKey}\``), created.body.body);
    assert.match(
      summary,
      /› flips on its first try \| 0 \| first flip, passed on retry \| #100 \(new\) \|/
    );
  });

  test(`with flaky-excuse-first, a first flip in a file the change touches stays red on ${event}`, async () => {
    const dir = fixture({ steady: 'steady' });
    writeFileSync(join(dir, FLIP), FIXTURES.flip);
    commitAll(dir, 'the PR adds a racy test');
    const state = github();
    const { flaky, sha } = await planned(dir, event);
    assert.deepEqual(JSON.parse(flaky).changed, [FLIP]);
    const run = await shard(dir, { flaky, sha, excuse: true });
    assert.equal(run.status, 1, run.out);
    assert.equal(record(dir).rows[0].kind, 'changed');
    assert.equal((await integration(dir, { flaky, sha, excuse: true })).status, 1);
    await report(dir, { flaky, event, excuse: true });
    assert.equal(posted(state, 'POST', '/repos/o/r/issues').length, 0);
  });

  test(`with flaky-excuse-first, a first flip of a strict row stays red and is filed on ${event}`, async () => {
    const dir = fixture({ 'guard-flip': 'flip', steady: 'steady' });
    const state = github();
    const { flaky, sha } = await planned(dir, event);
    const run = await shard(dir, { flaky, sha, excuse: true });
    assert.equal(run.status, 1, run.out);
    assert.equal(record(dir).rows[0].kind, 'strict');
    assert.equal((await integration(dir, { flaky, sha, excuse: true })).status, 1);
    await report(dir, { flaky, event, excuse: true });
    const [created] = posted(state, 'POST', '/repos/o/r/issues');
    assert.deepEqual(created?.body.labels, ['flaky-test', 'new', 'guard']);
  });
}

test('without flaky-excuse-first, a first flip in the merge queue stays red', async () => {
  const dir = fixture({ flip: 'flip', steady: 'steady' });
  github();
  const { flaky, sha } = await planned(dir, 'merge_group');
  assert.deepEqual(JSON.parse(flaky).changed, []);
  assert.equal((await shard(dir, { flaky, sha })).status, 1);
  assert.equal((await integration(dir, { flaky, sha })).status, 1);
});

test('with flaky-excuse-first, a known flake is excused as before, and named apart from a first flip', async () => {
  const dir = fixture({ flip: 'flip', 'tailscale-websocket': 'loads' });
  const flaky = JSON.stringify({ known: { [flipKey]: { issue: 7, commit: null } }, changed: [] });
  const run = await shard(dir, { flaky, excuse: true });
  assert.equal(run.status, 0, run.out);
  assert.match(run.out, /flips on its first try: known flake #7, passed on retry\n/);
  const passed = `1 known flake passed on retry (#7), 1 first flip passed on retry (${loadsKey})\n`;
  assert.ok(run.out.includes(`flaky: shard 0: PASS, ${passed}`), run.out);
  const gate = await integration(dir, { flaky, excuse: true });
  assert.equal(gate.status, 0, gate.out);
  assert.ok(gate.out.includes(`on exactly one shard, ${passed}`), gate.out);
});

test('with flaky-excuse-first, a test that fails twice stays red beside a first flip', async () => {
  const dir = fixture({ half: 'half', flip: 'flip' });
  github();
  const { flaky, sha } = await plan(dir);
  const run = await shard(dir, { flaky, sha, excuse: true });
  assert.equal(run.status, 1, run.out);
  assert.match(run.out, /› fails: failed twice\n/);
  const gate = await integration(dir, { flaky, sha, excuse: true });
  assert.equal(gate.status, 1, gate.out);
  assert.doesNotMatch(gate.out, /first flip/);
});

test("with flaky-excuse-first, a first flip stays red when plan can't tell which files the change touches", async () => {
  const dir = fixture({ steady: 'steady' });
  writeFileSync(join(dir, FLIP), FIXTURES.flip);
  commitAll(dir, 'the PR adds a racy test');
  github({ refuse: true });
  const { flaky, sha } = await plan(dir);
  assert.equal(flaky, '');
  const run = await shard(dir, { flaky, sha, excuse: true });
  assert.equal(run.status, 1, run.out);
  assert.equal((await integration(dir, { flaky, sha, excuse: true })).status, 1);
});

test('a first flip of an unknown, non-strict test stays red and is filed as new', async () => {
  const dir = fixture({ flip: 'flip', steady: 'steady' });
  const state = github();
  const { flaky, sha } = await plan(dir);
  const run = await shard(dir, { flaky, sha });
  assert.equal(run.status, 1, run.out);
  assert.match(run.out, /flaky: shard 0: rerunning test\/integration\/flip\.test\.mjs/);
  assert.match(
    run.out,
    /::error title=Flaky::test\/integration\/flip\.test\.mjs › flips on its first try: first flip/
  );
  assert.ok(existsSync(join(dir, 'junit/0.retry.xml')));
  assert.equal(record(dir).rows[0].kind, 'new');
  const gate = await integration(dir, { flaky, sha });
  assert.equal(gate.status, 1, gate.out);
  assert.match(gate.out, /integration: FAIL 1 of 2 tests failed/);
  const { summary } = await report(dir, { flaky });
  const [created] = posted(state, 'POST', '/repos/o/r/issues');
  assert.equal(created.body.title, 'flaky: flip.test.mjs › flips on its first try');
  assert.deepEqual(created.body.labels, ['flaky-test', 'new']);
  const marker = id('test/integration/flip.test.mjs', 'flips on its first try');
  assert.ok(created.body.body.includes(`Key: \`${marker}\``), created.body.body);
  assert.match(created.body.body, /the first try fails/);
  assert.match(created.body.body, new RegExp(`- Commit: ${sha}`));
  assert.match(
    summary,
    /\| `test\/integration\/flip\.test\.mjs` › flips on its first try \| 0 \| first flip.* \| #100 \(new\) \|/
  );
});

test('the same flip passes when an open issue knows the test from another commit, and comments on it', async () => {
  const dir = fixture({ flip: 'flip', steady: 'steady' });
  const marker = id('test/integration/flip.test.mjs', 'flips on its first try');
  const state = github({
    issues: [
      {
        number: 7,
        body: `flipped\n\n- Commit: 0ld\n\nKey: \`${marker}\``,
        labels: [{ name: 'flaky-test' }, { name: 'new' }],
      },
    ],
  });
  const { flaky, sha, log } = await plan(dir);
  const run = await shard(dir, { flaky, sha });
  assert.equal(run.status, 0, `${flaky}\n${log}`);
  assert.match(run.out, /flaky: shard 0: PASS, 1 known flake passed on retry \(#7\)/);
  const gate = await integration(dir, { flaky, sha });
  assert.equal(gate.status, 0, gate.out);
  assert.match(
    gate.out,
    /integration: PASS 2 tests in 1 JUnit reports, 2 of 2 test-glob files on exactly one shard, 1 known flake passed on retry \(#7\)/
  );
  await report(dir, { flaky });
  assert.equal(posted(state, 'POST', '/repos/o/r/issues').length, 0);
  const [note] = posted(state, 'POST', '/repos/o/r/issues/7/comments');
  assert.match(
    note.body.body,
    /- Run: https:\/\/github\.test\/o\/r\/actions\/runs\/42\/attempts\/1/
  );
  assert.match(note.body.body, /the first try fails/);
  assert.equal(posted(state, 'DELETE', '/repos/o/r/issues/7/labels/new').length, 1);
});

test("a strict row's flip stays red even when known, and its issue is terse with the guard label", async () => {
  const dir = fixture({ 'guard-flip': 'flip', steady: 'steady' });
  const state = github();
  const marker = id('test/integration/guard-flip.test.mjs', 'flips on its first try');
  const flaky = JSON.stringify({ known: { [marker]: { issue: 3, commit: null } }, changed: [] });
  const run = await shard(dir, { flaky });
  assert.equal(run.status, 1, run.out);
  assert.equal(record(dir).rows[0].kind, 'strict');
  assert.equal((await integration(dir, { flaky })).status, 1);
  await report(dir, { flaky });
  const [created] = posted(state, 'POST', '/repos/o/r/issues');
  assert.deepEqual(created.body.labels, ['flaky-test', 'new', 'guard']);
  assert.doesNotMatch(created.body.body, /the first try fails|~~~~/);
  assert.ok(created.body.body.includes(`Key: \`${marker}\``));
});

test('a flip of a test the PR changes stays red and files no issue', async () => {
  const dir = fixture({ steady: 'steady' });
  writeFileSync(join(dir, 'test/integration/flip.test.mjs'), FIXTURES.flip);
  commitAll(dir, 'the PR adds a racy test');
  const marker = id('test/integration/flip.test.mjs', 'flips on its first try');
  const state = github({
    issues: [{ number: 5, body: `Key: \`${marker}\``, labels: [{ name: 'flaky-test' }] }],
  });
  const { flaky, sha } = await plan(dir);
  assert.deepEqual(JSON.parse(flaky).changed, ['test/integration/flip.test.mjs']);
  const run = await shard(dir, { flaky, sha });
  assert.equal(run.status, 1, run.out);
  assert.match(run.out, /this PR's test is nondeterministic/);
  const { summary } = await report(dir, { flaky });
  assert.equal(posted(state, 'POST', '/repos/o/r/issues').length, 0);
  assert.equal(posted(state, 'POST', '/repos/o/r/issues/5/comments').length, 0);
  assert.match(summary, /not filed: the PR changes this test/);
});

test('a rerun that skips, cancels, runs no test, writes no JUnit or times out is red', async () => {
  const known = (file, name) => ({
    [id(`test/integration/${file}.test.mjs`, name)]: { issue: 1, commit: null },
  });
  const cases = [
    ['skips', 'skips on retry', {}, 'failure'],
    ['cancels', 'cancels on retry', {}, 'failure'],
    ['empty', 'registers nothing on retry', {}, 'the rerun ran no test'],
    [
      'flip',
      'flips on its first try',
      {
        test: `if [ "\${SLICC_TEST_RETRY:-}" = 1 ]; then exit 0; fi; node --test test/integration/*.test.mjs`,
      },
      'the rerun wrote no JUnit report',
    ],
    ['slow', 'hangs on retry', { minutes: 0.1 }, 'the rerun timed out'],
  ];
  for (const [file, name, options, why] of cases) {
    const dir = fixture({ [file]: file });
    const flaky = JSON.stringify({ known: known(file, name), changed: [] });
    const run = await shard(dir, { flaky, ...options });
    assert.equal(run.status, 1, `${file}: ${run.out}`);
    assert.ok(existsSync(join(dir, 'junit/0.flaky.json')), `${file}: ${run.out}`);
    assert.ok(run.out.includes(why) || record(dir).rows[0].kind === why, `${file}: ${run.out}`);
    assert.equal(record(dir).rows[0].excused, false, file);
    assert.equal((await integration(dir, { flaky })).status, 1, file);
  }
});

const LOADS = 'test/integration/tailscale-websocket.test.mjs';
const loadsKey = id(LOADS, LOADS);
const rowOf = (dir, name) => record(dir).rows.find((row) => row.name === name);

test('a file that fails to load and passes on the retry is a flip, filed like the other flips of its run', async () => {
  const dir = fixture({ 'tailscale-websocket': 'loads', flip: 'flip' });
  const state = github();
  const { flaky, sha } = await plan(dir);
  const run = await shard(dir, { flaky, sha });
  assert.equal(run.status, 1, run.out);
  const { rerun, rows } = record(dir);
  assert.equal(rerun.exit, 0);
  assert.deepEqual(
    rows
      .filter((row) => row.file === LOADS)
      .map(({ name, first, retry, kind }) => [name, first, retry, kind]),
    [
      [LOADS, 'fail', 'missing', 'new'],
      [
        'a program WebSocket goes through the Tailscale exit to a tailnet peer',
        'missing',
        'pass',
        'pass',
      ],
      [
        'after a program closes its WebSocket to a tailnet peer, its own close code still arrives',
        'missing',
        'pass',
        'pass',
      ],
    ]
  );
  assert.doesNotMatch(run.out, /failed twice|missing on the retry/);
  assert.equal((await integration(dir, { flaky, sha })).status, 1);
  const { summary } = await report(dir, { flaky });
  assert.deepEqual(
    posted(state, 'POST', '/repos/o/r/issues')
      .map((call) => call.body.title)
      .sort(),
    [
      'flaky: flip.test.mjs › flips on its first try',
      `flaky: tailscale-websocket.test.mjs › ${LOADS}`,
    ],
    summary
  );
  assert.ok(state.issues.some((issue) => issue.body.includes(`Key: \`${loadsKey}\``)));
});

test('a known file that fails to load and passes on the retry is excused', async () => {
  const dir = fixture({ 'tailscale-websocket': 'loads', steady: 'steady' });
  const flaky = JSON.stringify({ known: { [loadsKey]: { issue: 8, commit: null } }, changed: [] });
  const run = await shard(dir, { flaky });
  assert.equal(run.status, 0, run.out);
  assert.match(run.out, /flaky: shard 0: PASS, 1 known flake passed on retry \(#8\)/);
  const gate = await integration(dir, { flaky });
  assert.equal(gate.status, 0, gate.out);
  assert.match(gate.out, /1 known flake passed on retry \(#8\)/);
});

test('a file that fails to load stays a failure unless the rerun exits 0 with its own tests passing', async () => {
  const flaky = JSON.stringify({ known: { [loadsKey]: { issue: 8, commit: null } }, changed: [] });
  const all = 'node --test test/integration/*.test.mjs';
  const onRetry = (command) =>
    `if [ "\${SLICC_TEST_RETRY:-}" = 1 ]; then ${command}; else ${all}; fi`;
  const cases = [
    ['a rerun that exits 1', 'loads', `${all}; ${onRetry('exit 1')}`, 1],
    [
      'no test of the file in the retry',
      'loads',
      onRetry('node --test test/integration/flip.test.mjs'),
      0,
    ],
    ['a failing test in the retry', 'loads-fails', onRetry(`${all} || true`), 0],
    ['only skipped tests in the retry', 'loads-skips', all, 0],
  ];
  for (const [why, name, command, exit] of cases) {
    const dir = fixture({ 'tailscale-websocket': name, flip: 'flip' });
    const run = await shard(dir, { flaky, test: command });
    assert.equal(run.status, 1, `${why}: ${run.out}`);
    assert.equal(record(dir).rerun.exit, exit, `${why}: ${run.out}`);
    const { first, retry, kind, excused } = rowOf(dir, LOADS);
    assert.deepEqual(
      { first, retry, kind, excused },
      { first: 'fail', retry: 'missing', kind: 'failure', excused: false },
      why
    );
    assert.equal(rowOf(dir, 'flips on its first try').kind, 'new', why);
    assert.equal((await integration(dir, { flaky })).status, 1, why);
  }
});

test('a named test missing on the retry stays a failure and says so', async () => {
  const dir = fixture({ vanishes: 'vanishes' });
  const state = github();
  const { flaky, sha } = await plan(dir);
  const run = await shard(dir, { flaky, sha });
  assert.equal(run.status, 1, run.out);
  assert.equal(record(dir).rerun.exit, 0);
  assert.equal(rowOf(dir, 'is gone on retry').kind, 'failure');
  assert.match(run.out, /› is gone on retry: failed, then missing on the retry\n/);
  const { summary } = await report(dir, { flaky });
  assert.match(summary, /› is gone on retry \| 0 \| failed, then missing on the retry \|/);
  assert.equal(posted(state, 'POST', '/repos/o/r/issues').length, 0);
});

const PARENT = id('test/integration/parent.test.mjs', 'parent');

test('a test that failed before its subtests started and passes with them on the retry is a flip', async () => {
  const dir = fixture({ parent: 'parent' });
  const state = github();
  const { flaky, sha } = await plan(dir);
  const run = await shard(dir, { flaky, sha });
  assert.equal(run.status, 1, run.out);
  assert.equal(rowOf(dir, 'parent').kind, 'new', run.out);
  const { summary } = await report(dir, { flaky });
  assert.deepEqual(
    posted(state, 'POST', '/repos/o/r/issues').map((call) => call.body.title),
    ['flaky: parent.test.mjs › parent'],
    summary
  );
  const known = JSON.stringify({ known: { [PARENT]: { issue: 8, commit: null } }, changed: [] });
  const again = await shard(dir, { flaky: known });
  assert.equal(again.status, 0, again.out);
  const gate = await integration(dir, { flaky: known });
  assert.equal(gate.status, 0, gate.out);
});

test('a test that failed before its subtests started stays a failure unless it passes with all of them on the retry', async () => {
  const flaky = JSON.stringify({ known: { [PARENT]: { issue: 8, commit: null } }, changed: [] });
  for (const [name, exit] of [
    ['parent-fails', 1],
    ['parent-skips', 0],
    ['parent-late', 1],
    ['parent-gone', 0],
  ]) {
    const dir = fixture({ parent: name });
    const run = await shard(dir, { flaky });
    assert.equal(run.status, 1, `${name}: ${run.out}`);
    assert.equal(record(dir).rerun.exit, exit, `${name}: ${run.out}`);
    assert.equal(rowOf(dir, 'parent').kind, 'failure', `${name}: ${run.out}`);
    assert.equal((await integration(dir, { flaky })).status, 1, name);
  }
});

test('more failing files than flaky-retry are not rerun', async () => {
  const dir = fixture({ flip: 'flip', skips: 'skips' });
  const run = await shard(dir, { retry: 1 });
  assert.equal(run.status, 1, run.out);
  assert.match(run.out, /not rerun: 2 files failed, more than flaky-retry \(1\)/);
  assert.ok(!existsSync(join(dir, 'junit/0.retry.xml')));
  assert.equal(record(dir).rerun, null);
});

test('flaky-retry defaults to 0, which runs the tests once as before', async () => {
  assert.match(text, /\n {6}flaky-retry:\n {8}type: number\n {8}default: 0\n/);
  const dir = fixture({ flip: 'flip', steady: 'steady' });
  const run = await shard(dir, { retry: 0 });
  assert.equal(run.status, 1, run.out);
  assert.equal(run.out.match(/ℹ tests \d+/g).length, 1, run.out);
  assert.doesNotMatch(run.out, /flaky: /);
  assert.ok(!existsSync(join(dir, 'junit/0.flaky.json')));
  assert.ok(!existsSync(join(dir, 'junit/0.retry.xml')));
  assert.ok(!existsSync(join(dir, 'tmp/slicc-flaky')));
});

test("when plan can't read the issues, every flip stays red", async () => {
  const dir = fixture({ flip: 'flip', steady: 'steady' });
  github({ refuse: true });
  const { flaky, log, sha } = await plan(dir);
  assert.equal(flaky, '');
  assert.match(
    log,
    /::warning title=Flaky::no known flakes \(the open flaky-test issues: 403\), so every flip stays red/
  );
  const run = await shard(dir, { flaky, sha });
  assert.equal(run.status, 1, run.out);
  assert.equal(record(dir).rows[0].kind, 'new');
  assert.equal((await integration(dir, { flaky, sha })).status, 1);
});

const GO = [
  'if [ "${SLICC_TEST_RETRY:-}" = 1 ]; then outcome=""; else outcome=\'<failure message="flipped">flipped</failure>\'; fi',
  'printf \'<?xml version="1.0" encoding="utf-8"?>\\n<testsuites><testcase name="TestGuardHolds" file="test/integration">%s</testcase></testsuites>\\n\' "$outcome" > "$SLICC_TEST_JUNIT"',
  'printf \'test/integration/steady.test.mjs\\n\' > "${SLICC_TEST_JUNIT%.xml}-1.files"',
  '[ "${SLICC_TEST_RETRY:-}" = 1 ]',
].join('\n');
const goKey = id('test/integration', 'TestGuardHolds');
const goKnown = JSON.stringify({ known: { [goKey]: { issue: 4, commit: null } }, changed: [] });

function forge(dir) {
  writeFileSync(
    join(dir, 'junit/0.retry.xml'),
    '<?xml version="1.0" encoding="utf-8"?>\n<testsuites><testcase name="TestGuardHolds" file="test/integration"/></testsuites>\n'
  );
  const row = {
    file: 'test/integration',
    name: 'TestGuardHolds',
    key: goKey,
    first: 'fail',
    retry: 'pass',
    error: 'flipped',
    back: false,
    excused: true,
    kind: 'known',
    issue: 4,
  };
  writeFileSync(
    join(dir, 'junit/0.flaky.json'),
    JSON.stringify({
      ...record(dir),
      skipped: null,
      ok: true,
      rerun: { files: ['test/integration'], ms: 1, exit: 0, timedOut: false },
      rows: [row],
    })
  );
  return row;
}

test('a failing test whose JUnit names a directory, not a test file, is not rerun and stays red', async () => {
  const dir = fixture({ steady: 'steady' });
  const run = await shard(dir, { flaky: goKnown, test: GO });
  assert.equal(run.status, 1, run.out);
  assert.match(
    run.out,
    /flaky: shard 0: not rerun: a failing test names no test file: test\/integration\n/
  );
  assert.doesNotMatch(run.out, /rerunning/);
  assert.ok(!existsSync(join(dir, 'junit/0.retry.xml')));
  assert.equal(record(dir).rerun, null);
  assert.equal(record(dir).rows[0].kind, 'failure');
});

test("a forged flaky.json can't excuse a flip whose file isn't a test-glob file", async () => {
  const dir = fixture({ steady: 'steady' });
  await shard(dir, { flaky: goKnown, test: GO });
  forge(dir);
  const gate = await integration(dir, { flaky: goKnown });
  assert.equal(gate.status, 1, gate.out);
  assert.match(gate.out, /integration: FAIL 1 of 1 tests failed/);
  assert.doesNotMatch(gate.out, /known flake/);
});

test('no issue is filed for a flip whose file is a directory', async () => {
  const dir = fixture({ steady: 'steady' });
  await shard(dir, { test: GO });
  const row = forge(dir);
  const flaky = JSON.stringify({ known: {}, changed: [] });
  writeFileSync(
    join(dir, 'junit/0.flaky.json'),
    JSON.stringify({ ...record(dir), rows: [{ ...row, excused: false, kind: 'new' }] })
  );
  const state = github();
  const { log } = await report(dir, { flaky });
  assert.equal(posted(state, 'POST', '/repos/o/r/issues').length, 0, log);
  assert.equal(
    state.calls.filter((call) => call.method !== 'GET').length,
    0,
    JSON.stringify(state.calls)
  );
  assert.match(log, /flaky: test\/integration › TestGuardHolds: not filed: it names no test file/);
});

function zip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, body] of entries) {
    const data = Buffer.from(body);
    const packed = deflateRawSync(data);
    const named = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc32(data), 14);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(named.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(crc32(data), 16);
    central.writeUInt32LE(packed.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(named.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, named, packed);
    centrals.push(central, named);
    offset += 30 + named.length + packed.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

test('a test that fails only while the model skips one before it fails its retry too, and is not filed as flaky when a re-run passes the whole file', async () => {
  const dir = fixture({ order: 'order', steady: 'steady' });
  const { flaky, sha } = await plan(dir);
  const pick = join(dir, 'tmp/pick.json');
  writeFileSync(
    pick,
    JSON.stringify({ sha, skip: { 'test/integration/order.test.mjs': ['writes'] } })
  );
  const first = await shard(dir, { flaky, sha, pick });
  assert.equal(first.status, 1, first.out);
  assert.match(first.out, /flaky: shard 0: rerunning test\/integration\/order\.test\.mjs/);
  assert.equal(record(dir).rows.find((row) => row.name === 'reads').kind, 'failure');
  const failed = join(dir, 'tmp/slicc-flaky/failed/failed-0-1.json');
  const list = JSON.parse(readFileSync(failed, 'utf8'));
  assert.deepEqual(
    list.failed.map(({ name, picked }) => [name, picked]),
    [['reads', 1]]
  );
  rmSync(join(dir, 'junit'), { recursive: true, force: true });
  rmSync(join(dir, 'tmp/slicc-flaky'), { recursive: true, force: true });
  const again = await shard(dir, { flaky, sha, attempt: 2 });
  assert.equal(again.status, 0, again.out);
  const state = github({
    artifacts: [
      {
        id: 7,
        name: 'failed-0-1',
        expired: false,
        zip: zip([['failed-0-1.json', JSON.stringify(list)]]),
      },
    ],
  });
  const { log, summary } = await report(dir, { flaky, attempt: 2 });
  assert.equal(posted(state, 'POST', '/repos/o/r/issues').length, 0, log);
  assert.match(
    summary,
    /\| `test\/integration\/order\.test\.mjs` › reads \| 0 \| failed on attempt 1 with 1 test of its file skipped by the test model, then passed on attempt 2 \| not filed: it likely depends on a test the model skipped \|/
  );
});

test('a test that failed on an earlier attempt with nothing skipped and passes now is still filed', async () => {
  const dir = fixture({ steady: 'steady' });
  const { flaky, sha } = await plan(dir);
  await shard(dir, { flaky, sha, attempt: 2 });
  const list = {
    shard: '0',
    attempt: 1,
    sha,
    failed: [
      {
        file: 'test/integration/steady.test.mjs',
        name: 'passes',
        key: id('test/integration/steady.test.mjs', 'passes'),
        error: 'boom',
      },
    ],
  };
  const state = github({
    artifacts: [
      {
        id: 8,
        name: 'failed-0-1',
        expired: false,
        zip: zip([['failed-0-1.json', JSON.stringify(list)]]),
      },
    ],
  });
  const { summary } = await report(dir, { flaky, attempt: 2 });
  const [created] = posted(state, 'POST', '/repos/o/r/issues');
  assert.equal(created?.body.title, 'flaky: steady.test.mjs › passes', summary);
  assert.match(summary, /failed on attempt 1, then passed on attempt 2 \|/);
});

test('an issue for a file that failed to load closes after enough clean merge-group runs, and only runs where its tests passed count', async () => {
  const dir = fixture({ steady: 'steady', half: 'half', skipped: 'skipped' });
  const names = ['steady', 'half', 'skipped', 'absent'];
  const state = github({
    issues: names.map((name, index) => {
      const path = `test/integration/${name}.test.mjs`;
      return {
        number: index + 1,
        title: name,
        labels: [{ name: 'flaky-test' }],
        body: `Key: \`${id(path, path)}\`\n\n<!-- clean: 18 since 2026-01-01 -->`,
      };
    }),
  });
  const { flaky, sha } = await plan(dir, { event: 'merge_group' });
  await shard(dir, { flaky, sha });
  const now = () =>
    state.issues.map(({ title, state: at, body }) => [
      title,
      at,
      Number(/clean: (\d+) /.exec(body)[1]),
    ]);
  const others = names.slice(1).map((name) => [name, 'open', 18]);
  await report(dir, { flaky, event: 'merge_group' });
  assert.deepEqual(now(), [['steady', 'open', 19], ...others]);
  const { log } = await report(dir, { flaky, event: 'merge_group' });
  assert.deepEqual(now(), [['steady', 'closed', 20], ...others]);
  assert.match(log, /flaky: closed #1 after 20 clean merge-group runs/);
});

test('a file that failed to load on an earlier attempt is filed when its tests pass on a re-run, not when they are skipped', async () => {
  const dir = fixture({ later: 'loads-later', skipping: 'skips-later' });
  const { flaky, sha } = await plan(dir);
  const first = await shard(dir, { flaky, sha });
  assert.equal(first.status, 1, first.out);
  const list = readFileSync(join(dir, 'tmp/slicc-flaky/failed/failed-0-1.json'), 'utf8');
  const path = 'test/integration/later.test.mjs';
  assert.deepEqual(
    JSON.parse(list).failed.map(({ name }) => name),
    [path, 'test/integration/skipping.test.mjs']
  );
  rmSync(join(dir, 'junit'), { recursive: true, force: true });
  rmSync(join(dir, 'tmp/slicc-flaky'), { recursive: true, force: true });
  const again = await shard(dir, { flaky, sha, attempt: 2 });
  assert.equal(again.status, 0, again.out);
  const state = github({
    artifacts: [
      { id: 9, name: 'failed-0-1', expired: false, zip: zip([['failed-0-1.json', list]]) },
    ],
  });
  const { summary } = await report(dir, { flaky, attempt: 2 });
  const created = posted(state, 'POST', '/repos/o/r/issues').map(({ body }) => body);
  assert.deepEqual(
    created.map(({ title }) => title),
    [`flaky: later.test.mjs › ${path}`],
    summary
  );
  assert.ok(created[0].body.includes(`Key: \`${id(path, path)}\``), created[0].body);
  assert.match(summary, /failed on attempt 1, then passed on attempt 2 \|/);
});
