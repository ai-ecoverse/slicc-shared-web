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
  choose,
  context,
  draw,
  emptyModel,
  main,
  plan,
  predictor,
  readRun,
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
      return `${head}/>`;
    })
    .join('\n')}\n</testsuites>`;

const mock = `import { appendFileSync, readFileSync } from 'node:fs';
const api = JSON.parse(readFileSync(process.env.API, 'utf8'));
globalThis.fetch = async (url, { method = 'GET', headers, body }) => {
  const path = url.slice('https://api.test/'.length);
  appendFileSync(process.env.CALLS, JSON.stringify({ method, path, body: body && JSON.parse(body) }) + '\\n');
  if (headers.authorization !== 'Bearer token') return new Response('', { status: 401 });
  const answer = api[method === 'GET' ? path : method + ' ' + path];
  if (!answer) return new Response('', { status: 404 });
  if (answer.zip) return new Response(Buffer.from(answer.zip, 'base64'));
  return Response.json(answer);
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
    calls: readFileSync(join(work, 'calls'), 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line)),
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
            ['quiet', 'q2', 'skip'],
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
  assert.match(
    stdout,
    /model: no earlier model \(GET repos\/o\/r\/actions\/artifacts\?name=test-model&per_page=100&page=1: 404\)/
  );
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

test('choose skips a test only when it is old enough, had no real failure in the window, is not strict, not changed, and not drawn for this commit', () => {
  const m = model([
    entry(T('a'), 'quiet'),
    entry(T('a'), 'failed', { fail: day('11-20') }),
    entry(T('a'), 'young', { first: day('11-15') }),
    entry(T('a'), 'stale failure', { fail: day('10-20') }),
    entry(T('guard-x'), 'strict'),
    entry(T('b'), 'changed'),
    entry(T('c'), 'only quiet', { secs: 10 }),
    entry('test/lib/cases.mjs', 'helper'),
  ]);
  const options = {
    sha: 'abc',
    changed: [T('b')],
    strict: ['**/*guard*.test.*'],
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
  const broken = cliRun(
    dir,
    'select',
    { ...fixture, 'repos/o/r/actions/artifacts/81/zip': undefined },
    env
  );
  assert.deepEqual(broken.pick.skip, {});
  assert.match(broken.stdout, /::warning title=Test model::running every test/);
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
    quiet: [],
    glob: 'test/integration/**/*.test.mjs',
    out: 'model',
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
