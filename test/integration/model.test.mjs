import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { crc32, deflateRawSync } from 'node:zlib';
import { commitAll, initFixtureRepo } from '@ai-ecoverse/slicc-shared-web/testing';
import {
  absorb,
  boundary,
  choose,
  context,
  draw,
  emptyModel,
  main,
  passes,
  plan,
  predictor,
  readRun,
  realFailures,
} from '../../bin/slicc-model.mjs';

const cli = fileURLToPath(new URL('../../bin/slicc-model.mjs', import.meta.url));
const dirs = [];
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});
const temp = (prefix) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};
const NOW = '2026-12-01T12:00:00.000Z';
const ROOT = '/home/runner/_work/r/r';
const T = (name) => `test/integration/${name}.test.mjs`;
const MODELS = 'repos/o/r/actions/artifacts?name=test-model&per_page=100&page=1';
const ZIP = (id) => `repos/o/r/actions/artifacts/${id}/zip`;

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
  return Buffer.concat([...locals, directory, end]).toString('base64');
}

const junit = (rows) =>
  `<testsuites>\n${rows
    .map(([file, name, status, secs = 1]) => {
      const head = `<testcase name="${name}" time="${secs}" classname="test" file="${ROOT}/${T(file)}"`;
      if (status === 'fail')
        return `${head}><failure type="testCodeFailure" message="x"/></testcase>`;
      if (status === 'skip') return `${head}><skipped type="skipped" message="m"/></testcase>`;
      if (status === 'model')
        return `${head}><skipped type="skipped" message="slicc-model: no real failure in 30 days and not sampled for s3"/></testcase>`;
      return `${head}/>`;
    })
    .join('\n')}\n</testsuites>`;

const mock = `import { appendFileSync, readFileSync } from 'node:fs';
const api = JSON.parse(readFileSync(process.env.API, 'utf8'));
const seen = new Map();
const realNow = Date.now;
const realTimeout = globalThis.setTimeout;
let skew = 0;
const log = (entry) => appendFileSync(process.env.CALLS, JSON.stringify(entry) + '\\n');
Date.now = () => realNow() + skew;
globalThis.setTimeout = (fn, ms = 0, ...args) => {
  skew += ms;
  log({ sleep: ms });
  return realTimeout(fn, 0, ...args);
};
const reply = (answer, path, redirect) => {
  const headers = answer.headers ?? {};
  if (answer.network) throw new TypeError('fetch failed');
  if (answer.http) return new Response('', { status: answer.http, headers });
  if (answer.blob && path.startsWith('blob/')) return new Response('', { status: answer.blob });
  if (answer.zip && !path.startsWith('blob/') && redirect === 'manual')
    return new Response(null, { status: 302, headers: { ...headers, location: 'https://blob.test/blob/' + path } });
  if (answer.zip) return new Response(Buffer.from(answer.zip, 'base64'));
  return Response.json(answer, { headers });
};
globalThis.fetch = async (url, { method = 'GET', headers = {}, body, redirect } = {}) => {
  const blob = url.startsWith('https://blob.test/');
  const path = url.slice((blob ? 'https://blob.test/' : 'https://api.test/').length);
  log({ method, path, body: body && JSON.parse(body) });
  if (!blob && headers.authorization !== 'Bearer token') return new Response('', { status: 401 });
  if (blob && headers.authorization) return new Response('', { status: 400 });
  const key = blob ? path.slice('blob/'.length) : method === 'GET' ? path : method + ' ' + path;
  const answer = api[key];
  if (!answer) return new Response('', { status: 404 });
  if (!answer.seq) return reply(answer, path, redirect);
  const count = blob ? (seen.get(key) ?? 1) - 1 : (seen.get(key) ?? 0);
  if (!blob) seen.set(key, count + 1);
  return reply(answer.seq[Math.min(count, answer.seq.length - 1)], path, redirect);
};
`;

function git(dir, ...args) {
  const run = spawnSync('git', args, { cwd: dir, encoding: 'utf8', env: gitEnv() });
  assert.equal(run.status, 0, `git ${args.join(' ')}: ${run.stderr}`);
  return run.stdout.trim();
}

function gitEnv() {
  const env = { ...process.env, GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: '1' };
  for (const key of Object.keys(env))
    if (key.startsWith('GIT_') && !key.startsWith('GIT_CONFIG')) delete env[key];
  return env;
}

function repo(files) {
  const remote = temp('slicc-model-remote-');
  git(remote, 'init', '-q', '--bare', '-b', 'main');
  git(remote, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
  const dir = temp('slicc-model-repo-');
  initFixtureRepo(dir, { hooks: false });
  git(dir, 'checkout', '-q', '-b', 'main');
  for (const file of files) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), `import { test } from 'node:test';\ntest('x', () => {});\n`);
  }
  commitAll(dir, 'base');
  git(dir, 'remote', 'add', 'origin', `file://${remote}`);
  git(dir, 'push', '-q', 'origin', 'main');
  return { dir, remote };
}

function cliRun(dir, mode, fixture, env = {}) {
  const work = temp('slicc-model-api-');
  writeFileSync(join(work, 'api.json'), JSON.stringify(fixture));
  writeFileSync(join(work, 'mock.mjs'), mock);
  writeFileSync(join(work, 'output'), '');
  writeFileSync(join(work, 'calls'), '');
  const result = spawnSync(process.execPath, [cli, mode], {
    cwd: dir,
    encoding: 'utf8',
    env: {
      ...gitEnv(),
      NODE_OPTIONS: `--import=${join(work, 'mock.mjs')}`,
      API: join(work, 'api.json'),
      CALLS: join(work, 'calls'),
      GH_TOKEN: 'token',
      GITHUB_API_URL: 'https://api.test',
      GITHUB_REPOSITORY: 'o/r',
      GITHUB_REF_NAME: 'main',
      GITHUB_OUTPUT: join(work, 'output'),
      GLOB: 'test/integration/*.test.mjs',
      NOW,
      OUT: join(work, 'out'),
      ...env,
    },
  });
  assert.equal(result.status, 0, result.stderr);
  const log = readFileSync(join(work, 'calls'), 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  const read = (name) => {
    try {
      return JSON.parse(readFileSync(join(work, 'out', name), 'utf8'));
    } catch {
      return undefined;
    }
  };
  return {
    stdout: result.stdout,
    output: readFileSync(join(work, 'output'), 'utf8'),
    calls: log.filter((entry) => entry.path),
    sleeps: log.filter((entry) => entry.sleep !== undefined).map((entry) => entry.sleep),
    model: read('model.json'),
    pick: read('pick.json'),
  };
}

const run = (id, created, sha, branch, { fork = false } = {}) => ({
  id: id * 10,
  name: 'timings',
  expired: false,
  created_at: created,
  workflow_run: {
    id,
    head_sha: sha,
    head_branch: branch,
    repository_id: 1,
    head_repository_id: fork ? 2 : 1,
  },
});

const massRows = Array.from({ length: 30 }, (_, i) => ['mass', `m${i}`, i < 25 ? 'fail' : 'pass']);

function history() {
  const runs = [
    [run(6, '2026-11-28T10:00:00Z', 's6', 'other'), [['6.xml', junit(massRows)]]],
    [
      run(9, '2026-11-28T11:00:00Z', 's9', 'names'),
      [
        [
          '0.xml',
          junit([
            ['real', 'a &lt;b&gt; &#x3e; &#62; &amp; &bogus;', 'pass'],
            ['gone', 'g', 'fail'],
          ]),
        ],
        ['pick/pick.json', '{ not json'],
      ],
    ],
    [
      run(2, '2026-11-29T10:00:00Z', 's2', 'gh-readonly-queue/main/pr-1-abc'),
      [
        [
          'junit-0/0.xml',
          junit([
            ['quiet', 'q1', 'pass', 2],
            ['real', 'r1', 'pass'],
            ['flaky', 'f1', 'pass'],
            ['flaky', 'f2', 'pass'],
            ['edited', 'e1', 'pass'],
          ]),
        ],
        ['junit-0/0-1.times', [JSON.stringify({ file: T('quiet'), ms: 5000 })].join('\n')],
      ],
    ],
    [
      run(3, '2026-11-30T10:00:00Z', 's3', 'feature'),
      [
        [
          'junit-0/0.xml',
          junit([
            ['quiet', 'q1', 'pass', 4],
            ['real', 'r1', 'fail'],
            ['flaky', 'f1', 'fail'],
            ['flaky', 'f2', 'fail'],
            ['edited', 'e1', 'fail'],
            ['quiet', 'q2', 'model'],
          ]),
        ],
        ['junit-0/0.retry.xml', junit([['flaky', 'f1', 'pass']])],
        [
          'pick/pick.json',
          JSON.stringify({
            event: 'pull_request',
            changed: [T('edited')],
            sample: 0.1,
            sampled: { [T('quiet')]: ['q1'] },
          }),
        ],
      ],
    ],
    [
      run(7, '2026-11-30T11:00:00Z', 's3', 'feature'),
      [['0.xml', junit([['flaky', 'f2', 'pass']])]],
    ],
    [
      run(8, '2026-11-30T12:00:00Z', 's8', 'probe/try'),
      [['0.xml', junit([['real', 'p1', 'fail']])]],
    ],
    [run(4, '2026-12-01T09:00:00Z', 's4', 'late'), [['0.xml', junit([['real', 'late', 'fail']])]]],
    [
      run(5, '2026-11-30T09:00:00Z', 's5', 'fork', { fork: true }),
      [['0.xml', junit([['real', 'fork', 'fail']])]],
    ],
  ];
  const fixture = {
    [MODELS]: { artifacts: [] },
    'repos/o/r/actions/artifacts?name=timings&per_page=100&page=1': {
      artifacts: runs
        .map(([artifact]) => artifact)
        .sort((a, b) => b.created_at.localeCompare(a.created_at)),
    },
  };
  for (const [artifact, entries] of runs)
    fixture[`repos/o/r/actions/artifacts/${artifact.id}/zip`] = { zip: zip(entries) };
  return fixture;
}

const tracked = ['quiet', 'real', 'flaky', 'edited', 'mass'].map(T);

test('build learns from the settled runs: a real failure counts, a flake, a mass failure, an edited test, a quiet branch, a fork and an unsettled run do not', () => {
  const { dir } = repo(tracked);
  const { model, output, stdout, calls } = cliRun(dir, 'build', history(), { QUIET: 'probe/**' });
  assert.match(output, /^upload=true$/m);
  assert.match(
    stdout,
    /model: 37 tests, 6 new runs with 1 real failures, history since 2026-11-28T10:00:00Z, through 2026-12-01T06:00:00.000Z/
  );
  const entry = (file, name) => model.tests[`${T(file)}\u0000${name}`];
  assert.equal(entry('real', 'r1').fail, '2026-11-30T10:00:00Z');
  assert.equal(entry('real', 'r1').n, 0);
  for (const [file, name] of [
    ['flaky', 'f1'],
    ['flaky', 'f2'],
    ['edited', 'e1'],
    ['mass', 'm0'],
    ['real', 'p1'],
  ])
    assert.equal(entry(file, name).fail, null, name);
  assert.equal(entry('quiet', 'q1').n, 11, 'a sampled run counts ten times at a 10% sample');
  assert.equal(entry('quiet', 'q2'), undefined, 'a skipped test is no exposure');
  assert.equal(entry('real', 'late'), undefined);
  assert.equal(entry('real', 'fork'), undefined);
  assert.ok(model.files[T('quiet')].wall === 5);
  assert.equal(model.week.length, 6);
  assert.match(stdout, /model: no earlier model, building the first one/);
  assert.equal(model.pending, false);
  assert.equal(model.complete, NOW);
  assert.ok(entry('real', 'a <b> > > & &bogus;'), 'entities in a name are decoded');
  assert.ok(
    !Object.values(model.tests).some((test) => test.name === 'g'),
    'a file that is not in the repo is dropped'
  );
  assert.ok(
    !calls.some(
      (call) => call.path.includes('/artifacts/40/') || call.path.includes('/artifacts/50/')
    )
  );
});

test('a model built less than 20 hours ago is kept, and nothing is uploaded', () => {
  const { dir } = repo(tracked);
  const model = {
    ...emptyModel(Date.parse('2026-12-01T00:00:00Z')),
    through: '2026-11-30T18:00:00Z',
  };
  const { output, stdout, calls } = cliRun(dir, 'build', {
    'repos/o/r/actions/artifacts?name=test-model&per_page=100&page=1': {
      artifacts: [
        { id: 90, name: 'test-model', expired: false, created_at: '2026-12-01T00:00:00Z' },
      ],
    },
    'repos/o/r/actions/artifacts/90/zip': { zip: zip([['model.json', JSON.stringify(model)]]) },
  });
  assert.match(output, /^upload=false$/m);
  assert.match(stdout, /is fresh, nothing to do/);
  assert.ok(!calls.some((call) => call.path.includes('name=timings')));
});

const stored = (id, created, m) => ({
  [MODELS]: { artifacts: [{ id, name: 'test-model', expired: false, created_at: created }] },
  [ZIP(id)]: { zip: zip([['model.json', JSON.stringify(m)]]) },
});
const zipCalls = (calls, id) => calls.filter((call) => call.path === ZIP(id)).length;
const quiet = { QUIET: 'probe/**' };

test('a download that fails for a while is retried with backoff, honours retry-after, and the build takes every run', () => {
  const { dir } = repo(tracked);
  const clean = cliRun(dir, 'build', history(), quiet);
  const fixture = history();
  fixture[ZIP(30)] = { seq: [{ http: 503 }, { network: true }, fixture[ZIP(30)]] };
  fixture[ZIP(80)] = { seq: [{ http: 502, headers: { 'retry-after': '7' } }, fixture[ZIP(80)]] };
  fixture[ZIP(90)] = { seq: [{ ...fixture[ZIP(90)], blob: 503 }, fixture[ZIP(90)]] };
  const { model, output, stdout, sleeps, calls } = cliRun(dir, 'build', fixture, quiet);
  assert.match(output, /^upload=true$/m);
  assert.deepEqual(sleeps, [2000, 2000, 4000, 7000]);
  assert.equal(calls.filter((call) => call.path === `blob/${ZIP(90)}`).length, 2);
  assert.equal(zipCalls(calls, 30), 3);
  assert.match(stdout, /model: 37 tests, 6 new runs with 1 real failures/);
  assert.doesNotMatch(stdout, /::warning/);
  assert.deepEqual(model, clean.model);
});

test('a download that keeps failing stops the build before it and before an earlier run of the same commit, keeps what it took, and the next push resumes there although the model is fresh', () => {
  const { dir } = repo(tracked);
  const clean = cliRun(dir, 'build', history(), quiet);
  const fixture = history();
  const healthy = fixture[ZIP(70)];
  fixture[ZIP(70)] = { http: 503 };
  const first = cliRun(dir, 'build', fixture, quiet);
  assert.match(first.output, /^upload=true$/m);
  assert.equal(zipCalls(first.calls, 70), 5);
  assert.deepEqual(first.sleeps, [2000, 4000, 8000, 16000]);
  assert.equal(
    zipCalls(first.calls, 80),
    1,
    'the next run is only tried, to tell one bad artifact from an outage'
  );
  assert.equal(first.model.through, '2026-11-29T10:00:00Z', 'run 3 waits for its rerun, run 7');
  assert.equal(first.model.week.length, 3);
  assert.equal(first.model.pending, true);
  assert.equal(first.model.complete, null);
  assert.match(
    first.stdout,
    /::warning title=Test model::took 3 of 6 runs, through 2026-11-29T10:00:00Z, and stopped: GET repos\/o\/r\/actions\/artifacts\/70\/zip: 503 after 5 tries; artifact 70 of run 7 alone failed \(1 of 3 builds\); the next push to main resumes there/
  );
  const resumed = { ...history(), ...stored(99, NOW, first.model) };
  resumed[ZIP(70)] = healthy;
  const second = cliRun(dir, 'build', resumed, quiet);
  assert.match(second.output, /^upload=true$/m);
  assert.doesNotMatch(second.stdout, /is fresh/);
  for (const id of [60, 90, 20]) assert.equal(zipCalls(second.calls, id), 0, String(id));
  for (const id of [30, 70, 80]) assert.equal(zipCalls(second.calls, id), 1, String(id));
  assert.deepEqual(second.model, clean.model, 'the resumed model is the one a single build makes');
  const none = history();
  none[ZIP(60)] = { http: 500 };
  none[ZIP(90)] = { http: 500 };
  const empty = cliRun(dir, 'build', none, quiet);
  assert.doesNotMatch(empty.output, /upload=true/);
  assert.match(empty.stdout, /::warning title=Test model::took 0 of 6 runs/);
});

test('the batch boundary is a fixed point: holding a run back also holds back the earlier runs of every commit it defers, timestamp ties included', () => {
  const art = (sha, hour, id = hour) => ({
    id,
    created_at: `2026-11-30T${String(hour).padStart(2, '0')}:00:00Z`,
    workflow_run: { head_sha: sha },
  });
  const interleaved = [art('b', 1), art('a', 2), art('b', 3), art('a', 4)];
  assert.equal(boundary(interleaved, 3), 0, 'B, A, B, A stopped at the last A holds back both');
  assert.equal(boundary(interleaved, 4), 4);
  const tied = [art('b', 1), art('x', 2), art('b', 3, 30), art('y', 3, 31)];
  assert.equal(boundary(tied, 3), 0, 'a tie defers B, so the earlier B waits too');
  assert.equal(boundary([art('a', 1), art('b', 2), art('c', 9)], 2), 2);
  const rows = {
    b: [
      [junit([['real', 'r1', 'fail']]), junit([['real', 'r1', 'pass']])],
      [junit([['real', 'r2', 'pass']]), junit([['real', 'r2', 'pass']])],
    ],
  };
  const locate = (path) => path.slice(ROOT.length + 1);
  const runOf = (artifact, xml) =>
    readRun(
      [['0.xml', xml]],
      { sha: artifact.workflow_run.head_sha, created: artifact.created_at },
      locate
    );
  const runs = [
    runOf(interleaved[0], rows.b[0][0]),
    runOf(interleaved[1], rows.b[1][0]),
    runOf(interleaved[2], rows.b[0][1]),
    runOf(interleaved[3], rows.b[1][1]),
  ];
  const real = (kept) => {
    const passed = passes(kept);
    return kept.map((run) => realFailures(run, passed, []).size);
  };
  assert.deepEqual(real(runs), [0, 0, 0, 0], 'uninterrupted, B’s rerun clears its failure');
  assert.deepEqual(real(runs.slice(0, boundary(interleaved, 3))), []);
});

const stuckEnv = (hours) => ({
  ...quiet,
  NOW: new Date(Date.parse(NOW) + hours * 3600000).toISOString(),
});

function rebuild(dir, previous, hours, change = () => {}) {
  const fixture = { ...history(), ...(previous ? stored(99, NOW, previous) : {}) };
  change(fixture);
  return cliRun(dir, 'build', fixture, stuckEnv(hours));
}

test('an artifact that alone keeps failing is passed over, with a warning, only after it stopped three builds at least a day apart while a later one downloaded', () => {
  const { dir } = repo(tracked);
  const broken = (fixture) => {
    fixture[ZIP(70)] = { http: 500 };
  };
  const first = rebuild(dir, undefined, 0, broken);
  assert.equal(
    zipCalls(first.calls, 80),
    1,
    'the next artifact is tried to tell one bad artifact from an outage'
  );
  assert.deepEqual(first.model.stuck, { id: 70, count: 1, since: NOW, at: NOW });
  assert.equal(first.model.through, '2026-11-29T10:00:00Z');
  assert.match(first.stdout, /artifact 70 of run 7 alone failed \(1 of 3 builds\)/);
  const sameDay = rebuild(dir, first.model, 6, broken);
  assert.match(
    sameDay.stdout,
    /alone failed \(1 of 3 builds\)/,
    'a second stop on the same day does not count'
  );
  assert.doesNotMatch(sameDay.output, /upload=true/);
  const nextDay = rebuild(dir, first.model, 24, broken);
  assert.equal(nextDay.model.stuck.count, 2);
  assert.equal(nextDay.model.pending, true);
  const third = rebuild(dir, nextDay.model, 48, broken);
  assert.match(
    third.stdout,
    /::warning title=Test model::passed over artifact 70 of run 7: its download failed on 3 builds since 2026-12-01T12:00:00.000Z while later ones downloaded \(GET repos\/o\/r\/actions\/artifacts\/70\/zip: 500 after 5 tries\)/
  );
  assert.equal(third.model.stuck, null);
  assert.equal(third.model.pending, false);
  assert.ok(third.model.tests[`${T('real')}\u0000p1`], 'the runs after it are taken');
  assert.match(third.stdout, /\(1 runs gone\)/);
});

test('an outage, a rate limit, the budget or a recovery never moves a stuck artifact closer to being passed over', () => {
  const { dir } = repo(tracked);
  const outage = (fixture) => {
    fixture[ZIP(70)] = { http: 500 };
    fixture[ZIP(80)] = { http: 502 };
  };
  let model;
  for (const hours of [0, 24, 48, 72]) {
    const built = rebuild(dir, model, hours, outage);
    model = built.model ?? model;
    assert.equal(model.stuck ?? null, null, `hour ${hours}`);
    assert.equal(model.through, '2026-11-29T10:00:00Z');
  }
  const seeded = {
    ...emptyModel(Date.parse(NOW)),
    through: '2026-11-28T00:00:00Z',
    pending: true,
    stuck: { id: 70, count: 2, since: NOW, at: NOW },
  };
  const limited = rebuild(dir, seeded, 48, (fixture) => {
    fixture[ZIP(70)] = { http: 429, headers: { 'x-ratelimit-remaining': '0' } };
  });
  assert.deepEqual(limited.model.stuck, seeded.stuck);
  assert.equal(zipCalls(limited.calls, 80), 0);
  const budget = rebuild(dir, seeded, 48, (fixture) => {
    fixture[ZIP(30)].headers = { 'x-ratelimit-limit': '1000', 'x-ratelimit-remaining': '10' };
  });
  assert.deepEqual(budget.model.stuck, seeded.stuck);
  const healed = rebuild(dir, seeded, 48);
  assert.equal(healed.model.stuck, null);
  assert.equal(healed.model.pending, false);
  const forbidden = rebuild(dir, undefined, 0, (fixture) => {
    for (const key of Object.keys(fixture)) if (key.endsWith('/zip')) fixture[key] = { http: 403 };
  });
  assert.doesNotMatch(forbidden.output, /upload=true/, 'a missing permission records nothing');
  const firstStuck = rebuild(dir, undefined, 0, (fixture) => {
    fixture[ZIP(60)] = { http: 500 };
  });
  assert.match(
    firstStuck.output,
    /^upload=true$/m,
    'the count is kept even when nothing was taken'
  );
  assert.deepEqual(firstStuck.model.stuck, { id: 60, count: 1, since: NOW, at: NOW });
  assert.equal(firstStuck.model.week.length, 0);
});

test('a run whose artifact is gone (404 or 410) or unreadable is passed over, and the watermark moves past it', () => {
  const { dir } = repo(tracked);
  const fixture = history();
  fixture[ZIP(60)] = { zip: Buffer.from('not a zip').toString('base64') };
  fixture[ZIP(70)] = { http: 410 };
  fixture[ZIP(80)] = { http: 404 };
  const { model, stdout, calls, sleeps } = cliRun(dir, 'build', fixture, quiet);
  assert.deepEqual(sleeps, []);
  assert.equal(zipCalls(calls, 80), 1);
  assert.equal(model.through, '2026-12-01T06:00:00.000Z');
  assert.equal(model.pending, false);
  assert.equal(model.week.length, 3);
  assert.equal(model.tests[`${T('real')}\u0000p1`], undefined);
  assert.match(stdout, /model: \d+ tests, 3 new runs with \d+ real failures \(3 runs gone\)/);
});

test('rate limits: an exhausted budget stops at once, retry-after is honoured within the job timeout, and the build leaves the repo part of its hourly budget', () => {
  const { dir } = repo(tracked);
  const reset = String(Math.floor(Date.now() / 1000) + 1800);
  const limited = history();
  limited[ZIP(20)] = {
    http: 403,
    headers: {
      'x-ratelimit-limit': '1000',
      'x-ratelimit-remaining': '0',
      'x-ratelimit-reset': reset,
    },
  };
  const primary = cliRun(dir, 'build', limited, quiet);
  assert.equal(zipCalls(primary.calls, 20), 1);
  assert.deepEqual(primary.sleeps, []);
  assert.equal(primary.model.through, '2026-11-28T11:00:00Z');
  assert.equal(primary.model.pending, true);
  assert.match(
    primary.stdout,
    /stopped: GET repos\/o\/r\/actions\/artifacts\/20\/zip: 403 \(rate limited\)/
  );

  const secondary = history();
  secondary[ZIP(20)] = {
    seq: [{ http: 429, headers: { 'retry-after': '30' } }, secondary[ZIP(20)]],
  };
  const waited = cliRun(dir, 'build', secondary, quiet);
  assert.deepEqual(waited.sleeps, [30000]);
  assert.equal(waited.model.pending, false);

  const later = history();
  later[ZIP(20)] = { http: 429, headers: { 'retry-after': '3600' } };
  const late = cliRun(dir, 'build', later, { ...quiet, TIMEOUT: '20' });
  assert.deepEqual(late.sleeps, [], 'an hour does not fit in a 20-minute job');
  assert.equal(zipCalls(late.calls, 20), 1);
  assert.equal(late.model.through, '2026-11-28T11:00:00Z');

  const plain = history();
  plain[ZIP(20)] = { seq: [{ http: 429 }, plain[ZIP(20)]] };
  assert.deepEqual(cliRun(dir, 'build', plain, quiet).sleeps, [60000]);

  const forbidden = history();
  forbidden[ZIP(20)] = { http: 403 };
  const refused = cliRun(dir, 'build', forbidden, quiet);
  assert.equal(zipCalls(refused.calls, 20), 1);
  assert.match(
    refused.stdout,
    /stopped: GET repos\/o\/r\/actions\/artifacts\/20\/zip: 403; artifact 20 of run 2 alone failed \(1 of 3 builds\); the next/
  );

  const budget = history();
  budget[ZIP(60)].headers = { 'x-ratelimit-limit': '1000', 'x-ratelimit-remaining': '600' };
  budget[ZIP(90)].headers = { 'x-ratelimit-limit': '1000', 'x-ratelimit-remaining': '399' };
  const saved = cliRun(dir, 'build', budget, quiet);
  assert.equal(zipCalls(saved.calls, 20), 0);
  assert.equal(saved.model.through, '2026-11-28T11:00:00Z');
  assert.equal(saved.model.pending, true);
  assert.match(
    saved.stdout,
    /stopped: 399 of the repo's 1000 API requests left this hour, kept for its other jobs/
  );
});

test('a model that exists but cannot be read is never replaced, a gone one gives way to the one before it, and a transient failure is retried', () => {
  const { dir } = repo(tracked);
  const previous = {
    ...emptyModel(Date.parse('2026-11-30T00:00:00Z')),
    through: '2026-11-30T00:00:00.000Z',
    week: ['2026-11-29T00:00:00Z'],
    since: '2026-11-29T00:00:00Z',
  };
  for (const broken of [{ [MODELS]: { http: 503 } }, { [ZIP(91)]: { http: 502 } }]) {
    const fixture = { ...history(), ...stored(91, '2026-11-30T00:00:00Z', previous), ...broken };
    const { output, stdout, calls } = cliRun(dir, 'build', fixture, quiet);
    assert.match(output, /^upload=false$/m);
    assert.doesNotMatch(output, /upload=true/);
    assert.match(
      stdout,
      /::warning title=Test model::could not read the last test model, so it stays as it is: GET .*: 50\d after 5 tries/
    );
    assert.ok(!calls.some((call) => call.path.includes('name=timings')));
  }
  const listing = {
    artifacts: [
      { id: 92, name: 'test-model', expired: false, created_at: '2026-11-30T01:00:00Z' },
      { id: 91, name: 'test-model', expired: false, created_at: '2026-11-30T00:00:00Z' },
    ],
  };
  const fallback = {
    ...history(),
    ...stored(91, '2026-11-30T00:00:00Z', previous),
    [MODELS]: listing,
    [ZIP(92)]: { http: 404 },
  };
  fallback[ZIP(91)] = { seq: [{ http: 503 }, fallback[ZIP(91)]] };
  const built = cliRun(dir, 'build', fallback, quiet);
  assert.match(built.output, /^upload=true$/m);
  assert.deepEqual(built.sleeps, [2000]);
  assert.equal(built.model.since, '2026-11-29T00:00:00Z', 'the history goes on');
  assert.equal(built.model.week.length, 4);
  for (const id of [60, 90, 20]) assert.equal(zipCalls(built.calls, id), 0, String(id));
});

const day = (date) => `2026-${date}T00:00:00.000Z`;
function entry(file, name, { secs = 1, first = day('10-01'), fail = null, n = 100 } = {}) {
  return [
    `${file}\u0000${name}`,
    {
      file,
      name,
      secs,
      first,
      seen: day('11-30'),
      fail,
      n,
      e: n / 10,
      f: fail ? 1 : 0,
      at: day('11-30'),
    },
  ];
}
function model(entries, extra = {}) {
  return {
    ...emptyModel(Date.parse(day('12-01'))),
    tests: Object.fromEntries(entries),
    week: Array(40).fill(day('11-30')),
    ...extra,
  };
}

test('choose skips a test only when it is old enough, had no real failure in the window, is not listed to always run, not changed, and not drawn for this commit', () => {
  const m = model([
    entry(T('a'), 'quiet'),
    entry(T('a'), 'failed', { fail: day('11-20') }),
    entry(T('a'), 'young', { first: day('11-15') }),
    entry(T('a'), 'stale failure', { fail: day('10-20') }),
    entry(T('guard-x'), 'always'),
    entry(T('b'), 'changed'),
    entry(T('c'), 'only quiet', { secs: 10 }),
    entry('test/lib/cases.mjs', 'helper'),
  ]);
  const options = {
    sha: 'abc',
    changed: [T('b')],
    always: ['**/*guard*.test.*'],
    sample: 0,
    window: 30,
    files: [T('a'), T('b'), T('c'), T('guard-x'), T('d')],
  };
  const pick = choose(m, options);
  assert.deepEqual(pick.skip, {
    [T('a')]: ['quiet', 'stale failure'],
    [T('c')]: ['only quiet'],
    'test/lib/cases.mjs': ['helper'],
  });
  assert.deepEqual(pick.drop, [T('c')]);
  assert.equal(pick.skipped, 4);
  assert.equal(pick.tests, 8);
  assert.equal(pick.share[T('a')], 1 / 2);
  assert.deepEqual(choose(m, options), pick, 'the same commit picks the same tests');
  const all = choose(m, { ...options, sample: 1 });
  assert.deepEqual(all.skip, {});
  assert.deepEqual(all.sampled, {
    [T('a')]: ['quiet', 'stale failure'],
    [T('c')]: ['only quiet'],
    'test/lib/cases.mjs': ['helper'],
  });
  const none = choose(model([entry(T('a'), 'quiet')]), options);
  assert.deepEqual(none.skip, {}, 'a pick that would skip every test runs them all');
});

test('the draw is seeded by commit and test, uniform enough that the sample share holds', () => {
  assert.equal(draw('abc', 'f', 'n'), draw('abc', 'f', 'n'));
  assert.notEqual(draw('abc', 'f', 'n'), draw('abd', 'f', 'n'));
  const entries = Array.from({ length: 2000 }, (_, i) => entry(T('many'), `t${i}`));
  const pick = choose(model([...entries, entry(T('hot'), 'h', { fail: day('11-25') })]), {
    sha: 'seed',
    sample: 0.1,
    files: [],
  });
  const ran = 2000 - pick.skip[T('many')].length;
  assert.ok(ran > 150 && ran < 250, String(ran));
  assert.equal(pick.sampled[T('many')].length, ran);
  const other = choose(model(entries.concat([entry(T('hot'), 'h', { fail: day('11-25') })])), {
    sha: 'other',
    sample: 0.1,
    files: [],
  });
  assert.notDeepEqual(other.sampled, pick.sampled);
});

test('the prediction rises with a test’s own failures and its file’s, and with how often the repo runs', () => {
  const m = model([
    entry(T('a'), 'hot', { fail: day('11-29'), n: 0 }),
    entry(T('a'), 'sibling'),
    entry(T('b'), 'cold'),
  ]);
  m.tests[`${T('a')}\u0000hot`].f = 3;
  const chance = predictor(m);
  const [hot, sibling, cold] = Object.values(m.tests).map(chance);
  assert.ok(hot > sibling && sibling > cold && cold > 0, JSON.stringify([hot, sibling, cold]));
  const quieter = predictor({ ...m, week: m.week.slice(0, 4) });
  assert.ok(quieter(m.tests[`${T('b')}\u0000cold`]) < cold);
});

test('plan removes a file only when every test is quiet and its runs times its cost reach three times the value of a catch', () => {
  const m = model([
    entry(T('heavy'), 'h1', { secs: 60, n: 200 }),
    entry(T('heavy'), 'h2', { secs: 60, n: 250 }),
    entry(T('cheap'), 'c1', { secs: 1, n: 300 }),
    entry(T('guard-heavy'), 'g1', { secs: 600, n: 300 }),
    entry(T('hot'), 'h', { secs: 600, n: 300, fail: day('11-20') }),
    entry(T('young'), 'y', { secs: 600, n: 300, first: day('11-20') }),
    entry(T('mixed'), 'quiet', { secs: 200, n: 300 }),
    entry(T('mixed'), 'hot', { secs: 1, n: 3, fail: day('11-28') }),
  ]);
  m.files[T('heavy')] = { wall: 180, seen: day('11-30') };
  const files = ['heavy', 'cheap', 'guard-heavy', 'hot', 'young', 'mixed', 'gone'].map(T);
  const { remove, partial } = plan(m, {
    files,
    strict: ['**/*guard*.test.*'],
    window: 30,
    value: 7200,
  });
  assert.deepEqual(
    plan(m, { files, always: ['**/*heavy*.test.*'], window: 30, value: 7200 }).remove,
    [],
    'a file listed to always run is never removed either'
  );
  assert.deepEqual(
    remove.map((row) => [row.file, row.tests, row.runs, row.cost]),
    [[T('heavy'), 2, 200, 180]]
  );
  assert.deepEqual(
    partial.map((row) => [row.file, row.name]),
    [[T('mixed'), 'quiet']]
  );
  assert.deepEqual(plan(m, { files, strict: [], window: 30, value: 7200 * 40 }).remove, []);
});

function pruneFixture(extra = {}) {
  const m = model(
    [
      entry(T('heavy'), 'h1', { secs: 120, n: 200 }),
      entry(T('cheap'), 'c1', { secs: 1, n: 300 }),
      entry(T('mixed'), 'quiet', { secs: 200, n: 300 }),
      entry(T('mixed'), 'hot', { fail: day('11-28') }),
    ],
    { built: '2026-11-30T00:00:00.000Z', through: '2026-11-30T00:00:00.000Z', ...extra }
  );
  return {
    'repos/o/r/actions/artifacts?name=test-model&per_page=100&page=1': {
      artifacts: [
        { id: 90, name: 'test-model', expired: false, created_at: '2026-11-30T00:00:00Z' },
      ],
    },
    'repos/o/r/actions/artifacts/90/zip': { zip: zip([['model.json', JSON.stringify(m)]]) },
    'repos/o/r/actions/artifacts?name=timings&per_page=100&page=1': { artifacts: [] },
    'repos/o/r/pulls?state=open&head=o:slicc-model/prune': [],
    'POST repos/o/r/pulls': { number: 7 },
  };
}

test('in prune mode, the first build of the week pushes the removal to slicc-model/prune and opens a pull request that explains it', () => {
  const { dir, remote } = repo(['heavy', 'cheap', 'mixed'].map(T));
  const { model: built, calls, stdout } = cliRun(dir, 'build', pruneFixture(), { MODE: 'prune' });
  assert.match(
    stdout,
    /model: prune: opened the pull request removing test\/integration\/heavy\.test\.mjs/
  );
  assert.equal(built.pruned, NOW);
  assert.equal(
    git(remote, 'log', '-1', '--format=%s', 'slicc-model/prune'),
    'test: remove 1 test file with no real failure in 30 days'
  );
  assert.equal(
    git(remote, 'diff', '--name-status', 'main', 'slicc-model/prune'),
    `D\t${T('heavy')}`
  );
  const opened = calls.find((call) => call.method === 'POST');
  assert.equal(opened.path, 'repos/o/r/pulls');
  assert.equal(opened.body.head, 'slicc-model/prune');
  assert.equal(opened.body.base, 'main');
  assert.match(
    opened.body.body,
    /\| `test\/integration\/heavy\.test\.mjs` \| 1 \| 200 \| 2\.0 min \| /
  );
  assert.match(
    opened.body.body,
    /\| `test\/integration\/mixed\.test\.mjs` \| quiet \| 300 \| 3\.3 min \|/
  );
  assert.match(opened.body.body, /close and reopen it to run the checks/);
});

test('an open prune pull request is updated, and a prune less than a week old waits', () => {
  const { dir } = repo(['heavy', 'cheap', 'mixed'].map(T));
  const fixture = {
    ...pruneFixture(),
    'repos/o/r/pulls?state=open&head=o:slicc-model/prune': [{ number: 7 }],
    'PATCH repos/o/r/pulls/7': { number: 7 },
  };
  const { calls } = cliRun(dir, 'build', fixture, { MODE: 'prune' });
  assert.ok(calls.some((call) => call.method === 'PATCH' && call.path === 'repos/o/r/pulls/7'));
  assert.ok(!calls.some((call) => call.method === 'POST'));
  const recent = cliRun(dir, 'build', pruneFixture({ pruned: '2026-11-28T00:00:00.000Z' }), {
    MODE: 'prune',
  });
  assert.ok(!recent.calls.some((call) => call.path.includes('pulls')));
  assert.equal(recent.model.pruned, '2026-11-28T00:00:00.000Z');
  const selectMode = cliRun(dir, 'build', pruneFixture(), { MODE: 'select' });
  assert.ok(!selectMode.calls.some((call) => call.path.includes('pulls')));
});

test('select on a pull request takes the newest model built before the commit, records the changed files, and seeds the draw with the head commit', () => {
  const files = ['quiet', 'changed', 'hot'].map(T);
  const { dir } = repo(files);
  writeFileSync(join(dir, T('changed')), 'changed\n');
  commitAll(dir, 'pr');
  git(dir, 'push', '-q', 'origin', 'HEAD:refs/heads/pr');
  const head = git(dir, 'rev-parse', 'HEAD');
  const m = model([
    entry(T('quiet'), 'q'),
    entry(T('quiet'), 'q2'),
    entry(T('changed'), 'c'),
    entry(T('hot'), 'h', { fail: day('11-25') }),
  ]);
  const newer = { ...m, built: '2026-11-29T00:00:00.000Z', tests: {} };
  const fixture = {
    [`repos/o/r/commits/${head}`]: { commit: { committer: { date: '2026-12-01T06:00:00Z' } } },
    'repos/o/r/actions/artifacts?name=test-model&per_page=100&page=1': {
      artifacts: [
        { id: 82, name: 'test-model', expired: false, created_at: '2026-12-01T08:00:00Z' },
        { id: 81, name: 'test-model', expired: false, created_at: '2026-12-01T00:00:00Z' },
      ],
    },
    'repos/o/r/actions/artifacts/81/zip': { zip: zip([['model.json', JSON.stringify(m)]]) },
    'repos/o/r/actions/artifacts/82/zip': { zip: zip([['model.json', JSON.stringify(newer)]]) },
  };
  const env = {
    MODE: 'select',
    EVENT: 'pull_request',
    SHA: head,
    GITHUB_SHA: head,
    SAMPLE: '0',
  };
  const { pick, stdout } = cliRun(dir, 'select', fixture, env);
  assert.deepEqual(pick.changed, [T('changed')]);
  assert.deepEqual(pick.model, { artifact: 81, built: m.built });
  assert.deepEqual(pick.skip, { [T('quiet')]: ['q', 'q2'] });
  assert.deepEqual(pick.drop, [T('quiet')]);
  assert.equal(pick.sha, head);
  assert.match(
    stdout,
    /model: running 2 of 4 known tests \(50%\), skipping 2 in 1 files and 1 whole files/
  );
  assert.deepEqual(
    cliRun(dir, 'select', fixture, env).pick,
    pick,
    'a rerun of the same commit picks the same tests'
  );
  const build = cliRun(dir, 'select', fixture, { ...env, MODE: 'build' });
  assert.deepEqual(build.pick.skip, {});
  assert.deepEqual(build.pick.changed, [T('changed')]);
  assert.match(build.stdout, /model: running every test \(test-model is build\)/);
  const full = cliRun(dir, 'select', fixture, {
    ...env,
    FULL: '**/*changed*.test.mjs\n**/package.json',
  });
  assert.deepEqual(full.pick.skip, {});
  assert.equal(full.pick.model, null);
  assert.match(
    full.stdout,
    /model: running every test \(the pull request changes test\/integration\/changed\.test\.mjs, which matches test-model-full\)/
  );
  assert.deepEqual(cliRun(dir, 'select', fixture, { ...env, FULL: '**/package.json' }).pick, pick);
  const broken = cliRun(
    dir,
    'select',
    { ...fixture, 'repos/o/r/actions/artifacts/81/zip': undefined },
    env
  );
  assert.deepEqual(broken.pick.skip, {});
  assert.match(broken.stdout, /::warning title=Test model::running every test/);
});

test('select retries once and briefly, never waits out a rate limit, and runs every test when the model cannot be read or is not complete yet', () => {
  const { dir } = repo(['quiet', 'other'].map(T));
  writeFileSync(join(dir, T('other')), 'changed\n');
  commitAll(dir, 'pr');
  git(dir, 'push', '-q', 'origin', 'HEAD:refs/heads/pr');
  const head = git(dir, 'rev-parse', 'HEAD');
  const m = model([entry(T('quiet'), 'q'), entry(T('quiet'), 'q2'), entry(T('other'), 'o')]);
  const fixture = (extra = {}, stored81 = m) => ({
    [`repos/o/r/commits/${head}`]: { commit: { committer: { date: '2026-12-01T06:00:00Z' } } },
    ...stored(81, '2026-12-01T00:00:00Z', stored81),
    ...extra,
  });
  const env = { MODE: 'select', EVENT: 'pull_request', SHA: head, GITHUB_SHA: head, SAMPLE: '0' };
  const flaky = fixture();
  flaky[ZIP(81)] = { seq: [{ http: 503 }, flaky[ZIP(81)]] };
  const retried = cliRun(dir, 'select', flaky, env);
  assert.deepEqual(retried.sleeps, [1000]);
  assert.deepEqual(retried.pick.skip, { [T('quiet')]: ['q', 'q2'] });
  const down = cliRun(dir, 'select', fixture({ [MODELS]: { http: 503 } }), env);
  assert.deepEqual(down.sleeps, [1000]);
  assert.equal(down.calls.filter((call) => call.path === MODELS).length, 2);
  assert.deepEqual(down.pick.skip, {});
  assert.match(
    down.stdout,
    /::warning title=Test model::running every test \(GET .*: 503 after 2 tries\)/
  );
  const limited = cliRun(
    dir,
    'select',
    fixture({ [MODELS]: { http: 429, headers: { 'retry-after': '30' } } }),
    env
  );
  assert.deepEqual(limited.sleeps, []);
  assert.deepEqual(limited.pick.skip, {});
  const partial = cliRun(dir, 'select', fixture({}, { ...m, pending: true, complete: null }), env);
  assert.deepEqual(partial.pick.skip, {});
  assert.match(partial.stdout, /model: running every test \(the first model is not complete yet\)/);
  const resumed = cliRun(dir, 'select', fixture({}, { ...m, pending: true, complete: NOW }), env);
  assert.deepEqual(resumed.pick.skip, { [T('quiet')]: ['q', 'q2'] });
});

test('a prune that finds nothing, or fails, still uploads the model and waits a week', () => {
  const { dir } = repo(['heavy', 'cheap', 'mixed'].map(T));
  const quiet = pruneFixture();
  const cheap = model([entry(T('cheap'), 'c1', { secs: 1, n: 300 })], {
    built: '2026-11-30T00:00:00.000Z',
    through: '2026-11-30T00:00:00.000Z',
  });
  quiet['repos/o/r/actions/artifacts/90/zip'] = {
    zip: zip([['model.json', JSON.stringify(cheap)]]),
  };
  const none = cliRun(dir, 'build', quiet, { MODE: 'prune' });
  assert.match(none.stdout, /model: prune: no test file qualifies \(0 single tests do\)/);
  assert.equal(none.model.pruned, NOW);
  const refused = pruneFixture();
  delete refused['POST repos/o/r/pulls'];
  const failed = cliRun(dir, 'build', refused, { MODE: 'prune' });
  assert.match(
    failed.stdout,
    /::warning title=Test model::the weekly prune failed: POST repos\/o\/r\/pulls: 404/
  );
  assert.match(failed.output, /^upload=true$/m);
  assert.equal(failed.model.pruned, NOW);
});

test('outside a git checkout the build warns and uploads nothing, and an unknown command prints its usage', async () => {
  const dir = temp('slicc-model-bare-');
  const { output, stdout } = cliRun(dir, 'build', {
    [MODELS]: { artifacts: [] },
    'repos/o/r/actions/artifacts?name=timings&per_page=100&page=1': { artifacts: [] },
  });
  assert.match(stdout, /::warning title=Test model::git ls-files: /);
  assert.doesNotMatch(output, /upload=/);
  const errors = [];
  const error = console.error;
  console.error = (line) => errors.push(line);
  try {
    assert.equal(await main(['nope'], {}), 2);
  } finally {
    console.error = error;
  }
  assert.deepEqual(errors, ['usage: slicc-model build|select']);
});

test('select in the merge queue diffs against the queue base and skips nothing; an unknown commit runs every test', () => {
  const { dir } = repo(['quiet', 'changed'].map(T));
  const base = git(dir, 'rev-parse', 'HEAD');
  writeFileSync(join(dir, T('changed')), 'changed\n');
  commitAll(dir, 'queued');
  git(dir, 'push', '-q', 'origin', 'HEAD:refs/heads/gh-readonly-queue/main/pr-1');
  const head = git(dir, 'rev-parse', 'HEAD');
  const queued = cliRun(
    dir,
    'select',
    {},
    { MODE: 'prune', EVENT: 'merge_group', SHA: head, GITHUB_SHA: head, BASE: base }
  );
  assert.deepEqual(queued.pick.changed, [T('changed')]);
  assert.deepEqual(queued.pick.skip, {});
  assert.match(queued.stdout, /model: running every test \(not a pull request\)/);
  const unknown = cliRun(
    dir,
    'select',
    {},
    { MODE: 'select', EVENT: 'pull_request', SHA: 'f'.repeat(40), GITHUB_SHA: 'f'.repeat(40) }
  );
  assert.match(unknown.stdout, /::warning title=Test model::running every test \(git fetch: /);
  assert.deepEqual(unknown.pick.changed, []);
});

test('without settings the model reads GitHub, builds only, and uses the documented defaults', () => {
  const before = Date.now();
  const ctx = context({});
  assert.ok(ctx.now >= before && ctx.now <= Date.now());
  delete ctx.now;
  assert.deepEqual(ctx, {
    api: 'https://api.github.com',
    repo: undefined,
    token: '',
    mode: 'build',
    window: 30,
    sample: 0.1,
    value: 7200,
    strict: [],
    always: [],
    full: [],
    quiet: [],
    glob: 'test/integration/**/*.test.mjs',
    out: 'model',
    timeout: 20,
  });
  assert.deepEqual(
    choose(model([entry(T('a'), 'quiet'), entry(T('a'), 'hot', { fail: day('11-30') })]), {
      sha: 'x',
    }).skip,
    {
      [T('a')]: ['quiet'],
    }
  );
});

test('a test reported twice in one run fails if either report failed, and a missing time counts as zero', () => {
  const xml = `<testsuites><testcase name="twice" file="/w/${T('a')}"><failure/></testcase><testcase name="twice" time="2" file="/w/${T('a')}"/></testsuites>`;
  const run = readRun([['0.xml', xml]], { branch: 'feature' }, (path) => path.slice(3));
  assert.deepEqual(run.first.get(`${T('a')}\u0000twice`), {
    file: T('a'),
    name: 'twice',
    secs: 2,
    status: 'fail',
  });
  assert.equal(run.event, 'pull_request');
});

test('a sampled test counts as many runs only in a report the pick skipped tests in, so a re-run that ran whole files counts it once', () => {
  const pick = JSON.stringify({ event: 'pull_request', sample: 0.1, sampled: { [T('a')]: ['s'] } });
  const locate = (path) => path.slice(ROOT.length + 1);
  const picked = readRun(
    [
      [
        'junit-0/0.xml',
        junit([
          ['a', 's', 'pass'],
          ['a', 'q', 'model'],
        ]),
      ],
      ['pick/pick.json', pick],
    ],
    { branch: 'feature' },
    locate
  );
  assert.deepEqual([...picked.sampled], [`${T('a')}\u0000s`]);
  const whole = readRun(
    [
      [
        'junit-0/0.xml',
        junit([
          ['a', 's', 'pass'],
          ['a', 'q', 'pass'],
        ]),
      ],
      ['junit-1/1.xml', junit([['b', 'x', 'model']])],
      ['pick/pick.json', pick],
    ],
    { branch: 'feature' },
    locate
  );
  assert.deepEqual([...whole.sampled], []);
  assert.equal(whole.first.size, 2);
  const own = readRun(
    [
      [
        '0.xml',
        junit([
          ['a', 's', 'pass'],
          ['a', 'q', 'skip'],
        ]),
      ],
      ['pick/pick.json', pick],
    ],
    { branch: 'feature' },
    locate
  );
  assert.deepEqual([...own.sampled], [], 'a skip of its own is not the pick');
});

test('a strict test is skipped like any other unless it is listed to always run', () => {
  const m = model([
    entry(T('guard-x'), 'quiet guard'),
    entry(T('a'), 'quiet'),
    entry(T('a'), 'hot', { fail: day('11-28') }),
  ]);
  const base = { sha: 'abc', sample: 0, window: 30, files: [T('guard-x'), T('a')] };
  assert.deepEqual(choose(m, base).skip, {
    [T('guard-x')]: ['quiet guard'],
    [T('a')]: ['quiet'],
  });
  assert.deepEqual(choose(m, { ...base, always: ['**/*guard*.test.*'] }).skip, {
    [T('a')]: ['quiet'],
  });
});

test('a test the model knew as a leaf leaves the model once a run shows it with subtests, so the pick never skips its children', () => {
  const m = model([entry(T('a'), 'grows'), entry(T('a'), 'leaf')]);
  const xml = `<testsuites><testsuite name="grows"><testcase name="child" classname="grows" time="1" file="/w/${T('a')}"/></testsuite><testcase name="leaf" classname="test" time="1" file="/w/${T('a')}"/></testsuites>`;
  const run = readRun(
    [['0.xml', xml]],
    { branch: 'gh-readonly-queue/main/pr-1', created: day('11-30') },
    (path) => path.slice(3)
  );
  assert.deepEqual([...run.parents], [`${T('a')}\u0000grows`]);
  absorb(m, run, new Set());
  assert.equal(m.tests[`${T('a')}\u0000grows`], undefined);
  assert.ok(m.tests[`${T('a')}\u0000child`]);
  assert.ok(m.tests[`${T('a')}\u0000leaf`]);
  assert.ok(
    !(choose(m, { sha: 'x', sample: 0, files: [T('a')] }).skip[T('a')] ?? []).includes('grows')
  );
});

test('a nested subtest the model knew as a leaf also leaves it once a run shows it with subtests, whatever dots its names hold', () => {
  const m = model([entry(T('a'), 'mid.v2'), entry(T('a'), 'top'), entry(T('a'), 'flat')]);
  const xml = `<testsuites><testsuite name="top"><testsuite name="mid.v2"><testcase name="leaf" classname="top.mid.v2" time="1" file="/w/${T('a')}"/></testsuite><testcase name="flat" classname="top" time="1" file="/w/${T('a')}"/></testsuite><testsuite name="empty"/></testsuites>`;
  const run = readRun(
    [['0.xml', xml]],
    { branch: 'gh-readonly-queue/main/pr-1', created: day('11-30') },
    (path) => path.slice(3)
  );
  assert.deepEqual([...run.parents].sort(), [`${T('a')}\u0000mid.v2`, `${T('a')}\u0000top`]);
  absorb(m, run, new Set());
  assert.equal(m.tests[`${T('a')}\u0000mid.v2`], undefined);
  assert.equal(m.tests[`${T('a')}\u0000top`], undefined);
  assert.ok(m.tests[`${T('a')}\u0000flat`]);
  assert.ok(m.tests[`${T('a')}\u0000leaf`]);
});
