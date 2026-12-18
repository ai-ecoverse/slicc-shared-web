import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { crc32, deflateRawSync } from 'node:zlib';

const root = fileURLToPath(new URL('../..', import.meta.url));
const text = readFileSync(`${root}/.github/workflows/pipeline.yml`, 'utf8');
const dirs = [];
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function job(name) {
  const start = text.indexOf(`\n  ${name}:\n`);
  const next = text.slice(start + 1).search(/\n {2}[a-z-]+:\n/);
  return text.slice(start, next < 0 ? undefined : start + 1 + next);
}

const steps = (body) => body.split(/\n(?= {6}- )/).slice(1);

function zip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, body, store = false] of entries) {
    const data = Buffer.from(body);
    const packed = store ? data : deflateRawSync(data);
    const named = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(store ? 0 : 8, 8);
    local.writeUInt32LE(crc32(data), 14);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(named.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(store ? 0 : 8, 10);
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

const times = (rows) =>
  rows
    .map(([file, s]) => JSON.stringify({ file: `test/integration/${file}.test.mjs`, ms: s * 1000 }))
    .join('\n');

const mock = `import { appendFileSync, readFileSync } from 'node:fs';
const api = JSON.parse(readFileSync(process.env.API, 'utf8'));
globalThis.fetch = async (url, { headers }) => {
  const path = url.slice('https://api.test/'.length);
  appendFileSync(process.env.CALLS, path + '\\n');
  if (headers.authorization !== 'Bearer token') return new Response('', { status: 401 });
  const answer = api[path];
  if (!answer) return new Response('', { status: 404 });
  if (answer.zip) return new Response(Buffer.from(answer.zip, 'base64'));
  return Response.json(answer);
};
`;

const run = (id, event, repo = 'o/r') => ({ id, event, head_repository: { full_name: repo } });
const artifact = (id, name, runId, expired = false) => ({
  id,
  name,
  expired,
  workflow_run: { id: runId },
});

function api({ queued = [], pulls = [], timings = [], perRun = {}, zips = {} }) {
  const fixture = {
    'repos/o/r/actions/runs/999': { workflow_id: 7 },
    'repos/o/r/actions/workflows/7/runs?event=merge_group&status=completed&per_page=20': {
      workflow_runs: queued,
    },
    'repos/o/r/actions/workflows/7/runs?event=pull_request&status=completed&per_page=20': {
      workflow_runs: pulls,
    },
    'repos/o/r/actions/artifacts?name=timings&per_page=100': { artifacts: timings },
  };
  for (const [id, artifacts] of Object.entries(perRun))
    fixture[`repos/o/r/actions/runs/${id}/artifacts?per_page=100`] = { artifacts };
  for (const [id, entries] of Object.entries(zips))
    fixture[`repos/o/r/actions/artifacts/${id}/zip`] = { zip: zip(entries) };
  return fixture;
}

function split(fixture, total = 2, pick = undefined, extra = {}, names = ['a', 'b', 'c', 'd']) {
  const dir = mkdtempSync(join(tmpdir(), 'slicc-split-'));
  dirs.push(dir);
  mkdirSync(join(dir, 'test/integration'), { recursive: true });
  for (const name of names) writeFileSync(join(dir, `test/integration/${name}.test.mjs`), '');
  writeFileSync(join(dir, 'api.json'), JSON.stringify(fixture));
  writeFileSync(join(dir, 'mock.mjs'), mock);
  writeFileSync(join(dir, 'output'), '');
  if (pick) writeFileSync(join(dir, 'pick.json'), JSON.stringify(pick));
  const step = steps(job('plan')).find((s) => s.includes('id: split'));
  const lines = step.split('\n');
  const script = lines
    .slice(lines.findIndex((line) => /^ {8}run: \|$/.test(line)) + 1)
    .map((line) => line.slice(10))
    .join('\n');
  const result = spawnSync('bash', ['-eo', 'pipefail', '-c', script], {
    cwd: dir,
    encoding: 'utf8',
    env: {
      ...process.env,
      NODE_OPTIONS: `--import=${join(dir, 'mock.mjs')}`,
      API: join(dir, 'api.json'),
      CALLS: join(dir, 'calls'),
      GLOB: 'test/integration/*.test.mjs',
      TOTAL: String(total),
      GH_TOKEN: 'token',
      GITHUB_API_URL: 'https://api.test',
      GITHUB_REPOSITORY: 'o/r',
      GITHUB_RUN_ID: '999',
      GITHUB_OUTPUT: join(dir, 'output'),
      RUNNER_TEMP: dir,
      PICK: join(dir, 'pick.json'),
      TARGET: '0',
      MAX: '20',
      ATTEMPT: '1',
      ...extra,
    },
  });
  assert.equal(result.status, 0, result.stderr);
  const out = Object.fromEntries(
    readFileSync(join(dir, 'output'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => [
        line.slice(0, line.indexOf('=')),
        JSON.parse(line.slice(line.indexOf('=') + 1)),
      ])
  );
  const calls = readFileSync(join(dir, 'calls'), 'utf8').trim().split('\n');
  return {
    files: out.files.map((f) => f.slice(17, 18)),
    shards: out.split.map((s) =>
      s
        .split('\n')
        .filter(Boolean)
        .map((f) => f.slice(17, 18))
    ),
    stderr: result.stderr,
    calls,
    total: out.total,
    matrix: out.shards,
  };
}

test('a file slow only in an older run is weighted by its slow time', () => {
  const { shards, stderr } = split(
    api({
      queued: [run(3, 'merge_group'), run(2, 'merge_group')],
      timings: [artifact(30, 'timings', 3), artifact(20, 'timings', 2)],
      zips: {
        30: [
          [
            'junit-0/0-1.times',
            times([
              ['a', 10],
              ['b', 10],
            ]),
          ],
          [
            'junit-1/1-1.times',
            times([
              ['c', 10],
              ['d', 10],
            ]),
            true,
          ],
        ],
        20: [
          [
            'junit-0/0-1.times',
            times([
              ['a', 100],
              ['b', 9],
              ['c', 9],
              ['d', 9],
            ]),
          ],
        ],
      },
    })
  );
  assert.deepEqual(shards, [['a'], ['b', 'c', 'd']]);
  assert.match(stderr, /shard 0: 1 files, ~100 s\nshard 1: 3 files, ~30 s\n/);
  assert.match(
    stderr,
    /timings for 4 of 4 files, 4 by wall time, the most each took in 2 runs \(merge_group 3, merge_group 2\)\n/
  );
});

test('it takes the last ten runs with timings, merge queue runs first, never this run, a fork or an expired artifact', () => {
  const { stderr, calls } = split(
    api({
      queued: [999, 14, 13, 12].map((id) => run(id, 'merge_group')),
      pulls: [11, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1].map((id) =>
        run(id, 'pull_request', id === 10 ? 'fork/r' : 'o/r')
      ),
      timings: [9990, 140, 130, 120, 110, 100, 90, 80, 70, 60, 50, 40, 30, 20, 10].map((id) =>
        artifact(id, 'timings', id === 9990 ? 999 : id / 10, id === 130)
      ),
      zips: Object.fromEntries(
        [140, 120, 110, 90, 80, 70, 60, 50, 40, 30, 20, 10].map((id) => [
          id,
          [['junit-0/0-1.times', times([['a', id]])]],
        ])
      ),
    })
  );
  assert.match(
    stderr,
    /the most each took in 10 runs \(merge_group 14, merge_group 12, pull_request 11, pull_request 9, pull_request 8, pull_request 7, pull_request 6, pull_request 5, pull_request 4, pull_request 3\)\n/
  );
  assert.match(
    stderr,
    /shard 0: 2 files, ~280 s\nshard 1: 2 files, ~280 s\ntimings for 1 of 4 files/
  );
  assert.match(stderr, /\n0 files took over twice their median at most, spread evenly first\n/);
  assert.deepEqual(
    calls.filter((path) => path.endsWith('/zip')),
    [140, 120, 110, 90, 80, 70, 60, 50, 40, 30].map((id) => `repos/o/r/actions/artifacts/${id}/zip`)
  );
});

test('files that took over twice their median at most go one per shard before the rest fill by weight', () => {
  const rows = [
    [
      ['a', 100],
      ['b', 20],
      ['c', 10],
      ['d', 10],
    ],
    [
      ['a', 100],
      ['b', 60],
      ['c', 10],
      ['d', 10],
    ],
    [
      ['a', 100],
      ['b', 20],
      ['c', 40],
      ['d', 10],
    ],
  ];
  const { shards, stderr } = split(
    api({
      queued: [run(3, 'merge_group'), run(2, 'merge_group'), run(1, 'merge_group')],
      timings: [30, 20, 10].map((id) => artifact(id, 'timings', id / 10)),
      zips: Object.fromEntries(
        rows.map((row, i) => [30 - i * 10, [['junit-0/0-1.times', times(row)]]])
      ),
    })
  );
  assert.deepEqual(shards, [
    ['b', 'd'],
    ['c', 'a'],
  ]);
  assert.match(stderr, /shard 0: 2 files, ~70 s\nshard 1: 2 files, ~140 s\n/);
  assert.match(
    stderr,
    /\n2 files took over twice their median at most, spread evenly first: test\/integration\/b\.test\.mjs, test\/integration\/c\.test\.mjs\n/
  );
});

test('before any run has uploaded timings, it reads the junit artifacts of the newest run that has them, as before', () => {
  const xml =
    '<testsuites><testcase name="x" file="/w/test/integration/d.test.mjs" time="40"/></testsuites>';
  const { shards, stderr } = split(
    api({
      queued: [run(3, 'merge_group'), run(2, 'merge_group')],
      perRun: {
        3: [artifact(31, 'integration-0', 3)],
        2: [
          artifact(21, 'junit-0', 2),
          artifact(22, 'junit-1', 2),
          artifact(23, 'junit-2', 2, true),
        ],
      },
      zips: {
        21: [
          ['0-1.times', times([['a', 30]])],
          ['0.xml', xml],
        ],
        22: [
          ['1-1.times', times([['b', 10]])],
          ['1.files', 'x'],
        ],
      },
    })
  );
  assert.deepEqual(shards, [
    ['d', 'b'],
    ['a', 'c'],
  ]);
  assert.match(
    stderr,
    /timings for 3 of 4 files, 2 by wall time, the most each took in 1 runs \(merge_group 2\)\n/
  );
});

test('a junit row whose name has an unescaped > still counts its time', () => {
  const xml = [
    '<testsuites>',
    '<testcase name="a frame at data:text/html,&lt;h1>x&lt;/h1> keeps the lock" time="40" classname="test" file="/w/test/integration/d.test.mjs"/>',
    '<testcase name="reaches &lt;port>.kernel.localhost" time="20" classname="test" file="/w/test/integration/c.test.mjs"/>',
    '<testcase name="skipped when a > b" time="0" classname="test" file="/w/test/integration/c.test.mjs">',
    '<skipped type="skipped" message="true"/>',
    '</testcase>',
    '<testcase name="plain" time="5" classname="test" file="/w/test/integration/d.test.mjs"/>',
    '</testsuites>',
  ].join('\n');
  const { shards, stderr } = split(
    api({
      queued: [run(2, 'merge_group')],
      perRun: { 2: [artifact(21, 'junit-0', 2)] },
      zips: { 21: [['0.xml', xml]] },
    })
  );
  assert.deepEqual(shards, [
    ['d', 'c'],
    ['a', 'b'],
  ]);
  assert.match(stderr, /shard 0: 2 files, ~65 s\nshard 1: 2 files, ~65 s\n/);
  assert.match(
    stderr,
    /timings for 2 of 4 files, 0 by wall time, the most each took in 1 runs \(merge_group 2\)\n/
  );
});

test('when the API fails, every file counts the same and the split still comes out', () => {
  const fixture = api({ queued: [run(3, 'merge_group')], timings: [artifact(30, 'timings', 3)] });
  const { shards, stderr } = split(fixture);
  assert.deepEqual(shards, [
    ['a', 'c'],
    ['b', 'd'],
  ]);
  assert.match(
    stderr,
    /::warning title=Split::timings of earlier runs, stopped at repos\/o\/r\/actions\/artifacts\/30\/zip: 404\n/
  );
  assert.match(stderr, /timings for 0 of 4 files, 0 by wall time, the most each took in 0 runs\n/);
});

test('integration uploads the run timings as one artifact, and plan reads earlier runs through the API', () => {
  const upload = steps(job('integration')).find((step) => step.includes('name: timings'));
  assert.match(
    upload,
    /uses: actions\/upload-artifact@[0-9a-f]{40}\n {8}continue-on-error: true\n/
  );
  assert.match(upload, /path: \|\n {12}junit\/\*\*\/\*\.times\n {12}junit\/\*\*\/\*\.xml\n/);
  assert.ok(
    job('integration').indexOf('name: timings') < job('integration').indexOf('integration: FAIL')
  );
  assert.doesNotMatch(job('plan'), /action-download-artifact/);
  assert.match(job('plan'), /GH_TOKEN: \$\{\{ github\.token \}\}\n/);
  assert.match(job('plan'), /permissions:\n {6}contents: read\n {6}actions: read\n/);
});

test('the test model leaves out the files it skips whole and weighs the rest by the share of their time it keeps', () => {
  const fixture = api({
    queued: [run(3, 'merge_group')],
    timings: [artifact(30, 'timings', 3)],
    zips: {
      30: [
        [
          'junit-0/0-1.times',
          times([
            ['a', 100],
            ['b', 100],
            ['c', 60],
            ['d', 10],
          ]),
        ],
        [
          'junit-0/0.retry.xml',
          '<testcase name="x" file="/w/test/integration/d.test.mjs" time="500"/>',
        ],
      ],
    },
  });
  const { files, shards, stderr } = split(fixture, 2, {
    drop: ['test/integration/b.test.mjs'],
    share: { 'test/integration/a.test.mjs': 0.2 },
  });
  assert.deepEqual(files, ['a', 'c', 'd']);
  assert.deepEqual(shards, [['c'], ['a', 'd']]);
  assert.match(stderr, /shard 0: 1 files, ~60 s\nshard 1: 2 files, ~30 s\n/);
  assert.match(
    stderr,
    /the test model leaves out 1 files whose tests it skips: test\/integration\/b\.test\.mjs\n/
  );
  const plain = split(fixture);
  assert.deepEqual(plain.files, ['a', 'b', 'c', 'd']);
  const again = split(
    fixture,
    2,
    { drop: ['test/integration/b.test.mjs'], share: { 'test/integration/a.test.mjs': 0.2 } },
    { ATTEMPT: '2' }
  );
  assert.deepEqual(again.files, ['a', 'c', 'd'], 'a re-run keeps the dropped files out');
  assert.deepEqual(again.shards, [['a'], ['c', 'd']], 'and weighs the rest whole, as it runs them');
  assert.match(again.stderr, /shard 0: 1 files, ~100 s\nshard 1: 2 files, ~70 s\n/);
});

const concurrent = () =>
  api({
    queued: [run(3, 'merge_group')],
    timings: [artifact(30, 'timings', 3)],
    zips: {
      30: [
        [
          'junit-0/0-1.times',
          times([
            ['a', 60],
            ['b', 60],
            ['c', 60],
          ]),
        ],
        [
          'junit-0/0.xml',
          '<testsuites>\n<testcase name="x" file="/w/test/integration/a.test.mjs" time="59"/>\n<testcase name="x" file="/w/test/integration/b.test.mjs" time="59"/>\n<testcase name="x" file="/w/test/integration/c.test.mjs" time="59"/>\n<!-- duration_ms 60000 -->\n</testsuites>',
        ],
        ['junit-1/1-1.times', times([['d', 50]])],
        [
          'junit-1/1.xml',
          '<testsuites>\n<testcase name="x" file="/w/test/integration/d.test.mjs" time="49"/>\n<!-- duration_ms 50000 -->\n</testsuites>',
        ],
      ],
    },
  });

test('each file counts its share of its node --test run, so files that ran side by side are not counted once each', () => {
  const { shards, stderr, total, matrix } = split(concurrent());
  assert.deepEqual(shards, [['d'], ['a', 'b', 'c']]);
  assert.match(stderr, /shard 0: 1 files, ~50 s\nshard 1: 3 files, ~60 s\n/);
  assert.match(
    stderr,
    /timings for 4 of 4 files, 4 by wall time, the most each took in 1 runs \(merge_group 3\)\n2 of 2 node --test reports named their duration, so each of their files counts its share of it\n/
  );
  assert.equal(total, 2);
  assert.deepEqual(matrix, [0, 1]);
});

test('shard-target-minutes takes the shard count from the predicted time, up to max-shards and the number of files', () => {
  const cases = [
    [
      { TARGET: '1' },
      2,
      /shard-target-minutes 1: ~110 s of tests at each file's median, so 2 shards\n/,
    ],
    [
      { TARGET: '2' },
      1,
      /shard-target-minutes 2: ~110 s of tests at each file's median, so 1 shards\n/,
    ],
    [
      { TARGET: '0.5' },
      4,
      /shard-target-minutes 0\.5: ~110 s of tests at each file's median, so 4 shards\n/,
    ],
    [{ TARGET: '0.5', MAX: '3' }, 3, /so 3 shards, capped at 3 by max-shards 3\n/],
    [{ TARGET: '0.25' }, 4, /so 4 shards, capped at 4 by max-shards 20\n/],
    [{ TARGET: '0' }, 7, /^(?![\s\S]*shard-target-minutes)/],
  ];
  for (const [extra, count, log] of cases) {
    const { shards, stderr, total, matrix } = split(concurrent(), 7, undefined, extra);
    assert.equal(total, count, JSON.stringify(extra));
    assert.deepEqual(matrix, [...Array(count).keys()]);
    assert.equal(shards.length, count);
    assert.deepEqual(shards.flat().sort(), ['a', 'b', 'c', 'd']);
    assert.match(stderr, log, JSON.stringify(extra));
  }
  const slow = split(concurrent(), 2, undefined, { TARGET: '0.9' });
  assert.match(
    slow.stderr,
    /\n3 files took over 0\.9 minutes in every run, so no shard count brings their shard under it: test\/integration\/a\.test\.mjs, test\/integration\/b\.test\.mjs, test\/integration\/c\.test\.mjs\n/
  );
});

test('shard-target-minutes keeps shards until a run has timings', () => {
  const fixture = api({ queued: [run(3, 'merge_group')], timings: [artifact(30, 'timings', 3)] });
  const { total, stderr } = split(fixture, 3, undefined, { TARGET: '1' });
  assert.equal(total, 3);
  assert.match(stderr, /shard-target-minutes 1: no timings yet, so 3 shards from shards\n/);
});

test('the shard count and the split come from plan, and a fixed shards still sets the count', () => {
  const plan = job('plan');
  assert.match(
    plan,
    /\n {6}shards: \$\{\{ steps\.split\.outputs\.shards \|\| steps\.shards\.outputs\.shards \}\}\n/
  );
  assert.match(
    plan,
    /TARGET: \$\{\{ inputs\.shard-target-minutes \}\}\n {10}MAX: \$\{\{ inputs\.max-shards \}\}\n/
  );
  assert.match(
    text,
    /\n {6}shard-target-minutes:\n {8}type: number\n {8}default: 0\n {6}max-shards:\n {8}type: number\n {8}default: 20\n/
  );
  const { total } = split(concurrent(), 3);
  assert.equal(total, 3);
});

test('shard-target-minutes counts each file at its median, while the split still weighs it by its most', () => {
  const rows = [
    [
      ['a', 100],
      ['b', 10],
      ['c', 10],
      ['d', 10],
    ],
    [
      ['a', 10],
      ['b', 10],
      ['c', 10],
      ['d', 10],
    ],
    [
      ['a', 10],
      ['b', 10],
      ['c', 10],
      ['d', 10],
    ],
  ];
  const fixture = api({
    queued: [run(3, 'merge_group'), run(2, 'merge_group'), run(1, 'merge_group')],
    timings: [30, 20, 10].map((id) => artifact(id, 'timings', id / 10)),
    zips: Object.fromEntries(
      rows.map((row, i) => [30 - i * 10, [['junit-0/0-1.times', times(row)]]])
    ),
  });
  const { shards, stderr, total, matrix } = split(fixture, 7, undefined, { TARGET: '0.5' });
  assert.match(
    stderr,
    /shard-target-minutes 0\.5: ~40 s of tests at each file's median, so 2 shards\n/
  );
  assert.equal(total, 2);
  assert.deepEqual(matrix, [0, 1]);
  assert.deepEqual(shards, [['a'], ['b', 'c', 'd']]);
  assert.match(stderr, /shard 0: 1 files, ~100 s\nshard 1: 3 files, ~30 s\n/);
  const one = split(fixture, 7, undefined, { TARGET: '1' });
  assert.equal(one.total, 1);
  assert.match(one.stderr, /~40 s of tests at each file's median, so 1 shards\n/);
});

const sixFiles = (xml = '') =>
  api({
    queued: [run(3, 'merge_group')],
    timings: [artifact(30, 'timings', 3)],
    zips: {
      30: [
        [
          'junit-0/0-1.times',
          times([
            ['a', 10],
            ['b', 10],
            ['c', 10],
            ['d', 10],
            ['e', 10],
            ['f', 20],
          ]),
        ],
        ...(xml ? [['junit-0/0.xml', xml]] : []),
      ],
    },
  });
const six = ['a', 'b', 'c', 'd', 'e', 'f'];

test('with test-concurrency, each file goes to the shard whose wall time it raises least, running that many files at a time in the order Node sorts them', () => {
  const { shards, stderr } = split(sixFiles(), 2, undefined, { CONCURRENCY: '2' }, six);
  assert.deepEqual(shards, [
    ['f', 'c'],
    ['a', 'b', 'd', 'e'],
  ]);
  assert.match(
    stderr,
    /shard 0: 2 files, ~30 s, ~20 s of wall time at 2 files at a time in Node's order\nshard 1: 4 files, ~40 s, ~20 s of wall time at 2 files at a time in Node's order\n/
  );
  const one = split(sixFiles(), 2, undefined, {}, six);
  assert.deepEqual(one.shards, [
    ['f', 'c', 'e'],
    ['a', 'b', 'd'],
  ]);
  assert.match(one.stderr, /shard 0: 3 files, ~40 s\nshard 1: 3 files, ~30 s\n/);
  const same = split(sixFiles(), 2, undefined, { CONCURRENCY: '1' }, six);
  assert.deepEqual(same.shards, one.shards);
  assert.equal(same.stderr, one.stderr);
});

test('with test-concurrency, Node running a shorter file first leaves the longer one to finish last', () => {
  const { shards, stderr } = split(
    api({
      queued: [run(3, 'merge_group')],
      timings: [artifact(30, 'timings', 3)],
      zips: {
        30: [
          [
            'junit-0/0-1.times',
            times([
              ['a', 10],
              ['b', 10],
              ['c', 10],
              ['d', 30],
            ]),
          ],
        ],
      },
    }),
    1,
    undefined,
    { CONCURRENCY: '2' }
  );
  assert.deepEqual(shards, [['d', 'a', 'b', 'c']]);
  assert.match(
    stderr,
    /shard 0: 4 files, ~60 s, ~40 s of wall time at 2 files at a time in Node's order\n/
  );
});

test('with test-concurrency, a run whose files overlapped counts each file at its own wall time, not its share of the run', () => {
  const xml =
    '<testsuites>\n<testcase name="x" file="/w/test/integration/f.test.mjs" time="19"/>\n<!-- duration_ms 35000 -->\n</testsuites>';
  const shared = split(sixFiles(xml), 1, undefined, {}, six);
  assert.match(shared.stderr, /shard 0: 6 files, ~35 s\n/);
  const own = split(sixFiles(xml), 1, undefined, { CONCURRENCY: '2' }, six);
  assert.match(
    own.stderr,
    /shard 0: 6 files, ~70 s, ~40 s of wall time at 2 files at a time in Node's order\n/
  );
});

test('with test-concurrency, shard-target-minutes counts the time that many files at a time take', () => {
  const { total, stderr } = split(
    sixFiles(),
    7,
    undefined,
    { TARGET: '0.5', CONCURRENCY: '2' },
    six
  );
  assert.equal(total, 2);
  assert.match(
    stderr,
    /shard-target-minutes 0\.5: ~70 s of tests at each file's median, 2 files at a time, so 2 shards\n/
  );
  const one = split(sixFiles(), 7, undefined, { TARGET: '0.5' }, six);
  assert.equal(one.total, 3);
  assert.match(
    one.stderr,
    /shard-target-minutes 0\.5: ~70 s of tests at each file's median, so 3 shards\n/
  );
});

test('test-concurrency is an opt-in number input that reaches the split', () => {
  assert.match(text, /\n {6}test-concurrency:\n {8}type: number\n {8}default: 1\n/);
  assert.match(
    job('plan'),
    /MAX: \$\{\{ inputs\.max-shards \}\}\n {10}CONCURRENCY: \$\{\{ inputs\.test-concurrency \}\}\n/
  );
});

test('with test-solo, a file matching it runs after the shard’s others, so it adds its whole time to the shard’s wall time and goes where that is least', () => {
  const { shards, stderr } = split(
    sixFiles(),
    2,
    undefined,
    { CONCURRENCY: '2', SOLO: 'test/integration/f.test.mjs\n' },
    six
  );
  assert.deepEqual(shards, [
    ['f', 'e'],
    ['a', 'b', 'c', 'd'],
  ]);
  assert.match(
    stderr,
    /shard 0: 2 files, ~30 s, ~30 s of wall time at 2 files at a time in Node's order, its test-solo files after them\nshard 1: 4 files, ~40 s, ~20 s of wall time at 2 files at a time in Node's order, its test-solo files after them\n/
  );
  const without = split(sixFiles(), 2, undefined, { CONCURRENCY: '2' }, six);
  assert.deepEqual(without.shards, [
    ['f', 'c'],
    ['a', 'b', 'd', 'e'],
  ]);
});

test('with test-solo, shard-target-minutes counts a solo file’s whole time, not its share of the slots', () => {
  const extra = { TARGET: '0.4', CONCURRENCY: '2' };
  const shared = split(sixFiles(), 7, undefined, extra, six);
  assert.equal(shared.total, 2);
  const solo = split(
    sixFiles(),
    7,
    undefined,
    { ...extra, SOLO: 'test/integration/[ef].test.mjs' },
    six
  );
  assert.equal(solo.total, 3);
  assert.match(
    solo.stderr,
    /shard-target-minutes 0\.4: ~70 s of tests at each file's median, 2 files at a time, 2 alone after the rest, so 3 shards\n/
  );
});

test('test-solo is an opt-in string input that reaches the split', () => {
  assert.match(text, /\n {6}test-solo:\n {8}type: string\n {8}default: ''\n/);
  assert.match(
    job('plan'),
    /CONCURRENCY: \$\{\{ inputs\.test-concurrency \}\}\n {10}SOLO: \$\{\{ inputs\.test-solo \}\}\n/
  );
});
