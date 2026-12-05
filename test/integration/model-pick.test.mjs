import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { runInThisContext } from 'node:vm';

const run = promisify(execFile);
const shardPath = fileURLToPath(new URL('../../harness/shard.cjs', import.meta.url));
const dirs = [];
after(() => Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))));

const files = {
  'lib/cases.mjs': `import { test } from 'node:test';
export const cases = () => {
  test('shared kept', () => {});
  test('shared skipped', () => { throw new Error('ran'); });
};
`,
  'a.test.mjs': `import test, { describe, it } from 'node:test';
import { cases } from './lib/cases.mjs';
test('kept', () => {});
test('skipped', () => { throw new Error('ran'); });
describe('suite', () => {
  it('inner kept', () => {});
  it('inner skipped', () => { throw new Error('ran'); });
});
test('parent', async (t) => {
  await t.test('sub kept', () => {});
  await t.test('sub skipped', () => { throw new Error('ran'); });
});
test('callback', (t, done) => { setTimeout(done, 5); });
cases();
`,
  'b.test.cjs': `const test = require('node:test');
const { it } = require('node:test');
test('cjs kept', () => {});
it('cjs skipped', () => { throw new Error('ran'); });
`,
  'c.test.mjs': `import { test } from 'node:test';
test('kept in c', () => {});
`,
};

async function fixture(pick) {
  const dir = await mkdtemp(join(tmpdir(), 'slicc-pick-'));
  dirs.push(dir);
  await mkdir(join(dir, 'lib'));
  for (const [name, body] of Object.entries(files)) await writeFile(join(dir, name), body);
  if (pick) await writeFile(join(dir, 'pick.json'), JSON.stringify(pick));
  return dir;
}

async function shard(dir, pick = true) {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const all = ['a.test.mjs', 'b.test.cjs', 'c.test.mjs'];
  const { stdout } = await run(process.execPath, ['--test', ...all], {
    cwd: dir,
    env: {
      ...env,
      SLICC_TEST_FILES: all.join('\n'),
      SLICC_TEST_ALL: all.join('\n'),
      SLICC_TEST_SHARD: '0',
      SLICC_TEST_NODE_OPTIONS: '',
      SLICC_TEST_JUNIT: join(dir, 'junit.xml'),
      ...(pick ? { SLICC_TEST_PICK: join(dir, 'pick.json') } : {}),
      NODE_OPTIONS: `--require ${shardPath} --test-reporter=spec --test-reporter-destination=stdout --test-reporter=junit --test-reporter-destination=${join(dir, 'junit.xml')}`,
    },
  }).catch((error) => error);
  const reports = (await readdir(dir)).filter((name) => name.endsWith('.xml'));
  const xml = (await Promise.all(reports.map((name) => readFile(join(dir, name), 'utf8')))).join(
    '\n'
  );
  const cases = {};
  for (const [, attrs, body = ''] of xml.matchAll(
    /<testcase\b((?:[^"'>]|"[^"]*")*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g
  )) {
    const name = /name="([^"]*)"/.exec(attrs)[1];
    const file = /file="([^"]*)"/.exec(attrs)[1];
    cases[name] = {
      file: file.slice(file.lastIndexOf(dir.split('/').at(-1)) + dir.split('/').at(-1).length + 1),
      skipped: /<skipped\b[^>]*\bmessage="([^"]*)"/.exec(body)?.[1],
    };
  }
  return { stdout, cases };
}

const pick = {
  sha: 'abcdef0123456789',
  window: 30,
  skip: {
    'a.test.mjs': ['skipped', 'inner skipped', 'sub skipped'],
    'lib/cases.mjs': ['shared skipped'],
    'b.test.cjs': ['cjs skipped'],
  },
};

test('with a pick, the tests it lists are reported as skipped, with the reason, and every other test runs where it was written', async () => {
  const { stdout, cases } = await shard(await fixture(pick));
  assert.match(stdout, /ℹ pass 8\n/);
  assert.match(stdout, /ℹ fail 0\n/);
  assert.match(stdout, /ℹ skipped 5\n/);
  const reason = 'slicc-model: no real failure in 30 days and not sampled for abcdef012345';
  for (const name of ['skipped', 'inner skipped', 'sub skipped', 'shared skipped', 'cjs skipped'])
    assert.equal(cases[name]?.skipped, reason, name);
  for (const name of [
    'kept',
    'inner kept',
    'sub kept',
    'callback',
    'shared kept',
    'cjs kept',
    'kept in c',
  ])
    assert.equal(cases[name]?.skipped, undefined, name);
  assert.deepEqual(
    Object.fromEntries(Object.entries(cases).map(([name, { file }]) => [name, file])),
    {
      kept: 'a.test.mjs',
      skipped: 'a.test.mjs',
      'inner kept': 'a.test.mjs',
      'inner skipped': 'a.test.mjs',
      'sub kept': 'a.test.mjs',
      'sub skipped': 'a.test.mjs',
      callback: 'a.test.mjs',
      'shared kept': 'lib/cases.mjs',
      'shared skipped': 'lib/cases.mjs',
      'cjs kept': 'b.test.cjs',
      'cjs skipped': 'b.test.cjs',
      'kept in c': 'c.test.mjs',
    }
  );
});

test('a name is skipped only in the file that registers it, and a failure still points at its own line', async () => {
  const { stdout, cases } = await shard(
    await fixture({ ...pick, skip: { 'c.test.mjs': ['kept', 'cjs kept'] } })
  );
  assert.equal(cases.kept.skipped, undefined);
  assert.equal(cases['cjs kept'].skipped, undefined);
  assert.match(stdout, /test at a\.test\.mjs:4:1\n✖ skipped/);
  assert.match(stdout, /test at a\.test\.mjs:7:3\n✖ inner skipped/);
  assert.match(stdout, /test at a\.test\.mjs:11:11\n✖ sub skipped/);
  assert.match(stdout, /test at lib\/cases\.mjs:4:3\n✖ shared skipped/);
  assert.match(stdout, /test at b\.test\.cjs:4:1\n✖ cjs skipped/);
});

test('without a pick, or with an empty or unreadable one, every test runs and fails as written', async () => {
  for (const [given, withPick] of [
    [undefined, false],
    [{ skip: {} }, true],
    [undefined, true],
  ]) {
    const { stdout, cases } = await shard(await fixture(given), withPick);
    assert.match(stdout, /ℹ fail 6\n/);
    assert.ok(Object.values(cases).every((entry) => entry.skipped === undefined));
  }
});

test('the stand-in for node:test runs a test called from outside any file, without a pick', () => {
  const wrapper = new URL('../../harness/pick-test.mjs', import.meta.url).href;
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  delete env.SLICC_TEST_PICK;
  const result = spawnSync(
    process.execPath,
    ['--input-type=module', '-e', `import test from '${wrapper}';\ntest('from eval', () => {});`],
    { encoding: 'utf8', env }
  );
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /✔ from eval/);
});

test('shard.cjs preloads the pick into each test file’s process only when a pick is set', () => {
  const require = createRequire(import.meta.url);
  const saved = {
    argv: [...process.argv],
    execArgv: [...process.execArgv],
    env: { ...process.env },
  };
  try {
    for (const [given, expected] of [
      ['/nowhere/pick.json', true],
      [undefined, false],
    ]) {
      process.execArgv.push('--test');
      delete process.env.NODE_TEST_CONTEXT;
      delete process.env.SLICC_TEST_JUNIT;
      Object.assign(process.env, {
        SLICC_TEST_FILES: 'a.test.mjs',
        SLICC_TEST_SHARD: '1',
        SLICC_TEST_NODE_OPTIONS: '--no-warnings',
      });
      if (given) process.env.SLICC_TEST_PICK = given;
      else delete process.env.SLICC_TEST_PICK;
      delete require.cache[shardPath];
      require(shardPath);
      assert.equal(process.env.NODE_OPTIONS.includes('harness/pick.cjs'), expected, String(given));
      assert.ok(process.env.NODE_OPTIONS.startsWith('--no-warnings'));
      process.argv.splice(0, Number.POSITIVE_INFINITY, ...saved.argv);
      process.execArgv.splice(0, Number.POSITIVE_INFINITY, ...saved.execArgv);
    }
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in saved.env)) delete process.env[key];
    Object.assign(process.env, saved.env);
    process.argv.splice(0, Number.POSITIVE_INFINITY, ...saved.argv);
    process.execArgv.splice(0, Number.POSITIVE_INFINITY, ...saved.execArgv);
  }
});

test('a skipped parent still runs when its callback registers subtests itself; one whose helper registers them is skipped, and a page helper is just a leaf', async () => {
  const dir = await fixture({
    sha: 'abc',
    skip: {
      'd.test.mjs': [
        'old parent',
        'helper parent',
        'global parent',
        'quiet leaf',
        'plain leaf',
        'page leaf',
      ],
    },
  });
  await writeFile(
    join(dir, 'd.test.mjs'),
    `import { test } from 'node:test';
const register = (t) => t.test('helper child', () => { throw new Error('helper child ran'); });
test('old parent', async (t) => {
  await t.test('new child', () => { throw new Error('new child ran'); });
});
test('helper parent', (t) => register(t));
test('global parent', async () => {
  await test('global child', () => { throw new Error('global child ran'); });
});
test('quiet leaf', (t) => { t.diagnostic('x'); throw new Error('quiet leaf ran'); });
test('plain leaf', () => { throw new Error('plain leaf ran'); });
const page = (t) => { t.after(() => {}); return { goto: () => { throw new Error('page leaf ran'); } }; };
test('page leaf', (t) => page(t).goto());
`
  );
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const { stdout } = await run(process.execPath, ['--test', 'd.test.mjs'], {
    cwd: dir,
    env: {
      ...env,
      SLICC_TEST_FILES: 'd.test.mjs',
      SLICC_TEST_ALL: 'd.test.mjs',
      SLICC_TEST_SHARD: '0',
      SLICC_TEST_NODE_OPTIONS: '',
      SLICC_TEST_PICK: join(dir, 'pick.json'),
      NODE_OPTIONS: `--require ${shardPath}`,
    },
  }).catch((error) => error);
  assert.match(stdout, /new child ran/);
  assert.match(stdout, /global child ran/);
  assert.doesNotMatch(stdout, /quiet leaf ran|plain leaf ran|page leaf ran/);
  assert.doesNotMatch(
    stdout,
    /helper child ran/,
    'the known trade: test-model-always or the merge queue covers it'
  );
  assert.match(stdout, /ℹ skipped 4\n/);
});

test('parents tells a leaf from a callback that may register subtests', async () => {
  const { parents } = await import('../../harness/pick-test.mjs');
  const helper = () => {};
  for (const [fn, expected] of [
    [() => {}, false],
    [(t, done) => done(), false],
    [(t) => t.assert.ok(true), false],
    [async (t) => t.test('x', () => {}), true],
    [(ctx) => ctx.it('x'), true],
    [(t) => helper(1, t), false],
    [({ test }) => test('x'), true],
    [({ it: register }) => register('x'), true],
    [({ signal }) => signal, false],
    [(t) => t['test']('x'), true],
    [
      (t) => {
        const alias = t;
        return alias;
      },
      false,
    ],
    [(t) => helper(...[t]), false],
    [async (t) => (await helper(t)).goto('/'), false],
    [
      async function named(t) {
        await t.test('x');
      },
      true,
    ],
    [runInThisContext("(function () { return arguments[0].test('x'); })"), true],
    [() => helper(), false],
    [() => [1].map((x) => x.split(',')), false],
    ['not a function', false],
  ])
    assert.equal(parents(fn), expected, String(fn));
});
