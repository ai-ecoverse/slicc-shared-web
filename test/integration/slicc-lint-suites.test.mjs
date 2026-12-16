import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const repo = fileURLToPath(new URL('../../', import.meta.url));
const bin = join(repo, 'bin', 'slicc-lint-suites.mjs');
const scratch = mkdtempSync(join(tmpdir(), 'slicc-lint-suites-'));
after(() => rmSync(scratch, { recursive: true, force: true }));

const lint = (cwd) => spawnSync(process.execPath, [bin], { cwd, encoding: 'utf8' });

const tree = (files, slicc) => {
  const dir = mkdtempSync(join(scratch, 'tree-'));
  if (slicc !== undefined) writeFileSync(join(dir, 'package.json'), JSON.stringify({ slicc }));
  if (files) mkdirSync(join(dir, 'test/integration'), { recursive: true });
  for (const [name, body] of Object.entries(files ?? {})) {
    writeFileSync(join(dir, 'test/integration', name), body.join('\n'));
  }
  return dir;
};

const named = (stderr) => stderr.match(/^slicc-lint-suites: \S+:\d+:/gm);

test('every integration suite here registers its tests before any top-level await, so it passes', () => {
  const run = lint(repo);
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.match(
    run.stdout,
    /^slicc-lint-suites: PASS \d+ suites register every test before a top-level await$/m
  );
});

test('a repo without test/integration passes with a line that says so', () => {
  const run = lint(tree());
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.equal(run.stdout, 'slicc-lint-suites: PASS 0 suites, no test/integration/ here\n');
});

test('each top-level await after the first test is named by file and line, with why and what to do, and fails', () => {
  const run = lint(
    tree({
      'late.test.mjs': [
        "import { after, test } from 'node:test';",
        'const chrome = await Promise.resolve({ close() {} });',
        'after(() => chrome.close());',
        "test.skip('one', async () => {",
        '  await Promise.resolve();',
        '});',
        'const files = await Promise.resolve([]);',
        "test('two', () => files);",
        'for await (const name of []) test(name, () => {});',
        '',
      ],
      'nested.test.mjs': [
        "import { describe, it } from 'node:test';",
        "describe.only('group', () => {",
        "  it('one', () => {});",
        '});',
        'if (process.env.X) {',
        '  await using handle = { async [Symbol.asyncDispose]() {} };',
        '}',
        '',
      ],
      'early.test.mjs': [
        "import { after, test } from 'node:test';",
        'const chrome = await Promise.resolve({ close() {} });',
        'after(() => chrome.close());',
        'const read = async () => await Promise.resolve(1);',
        "test('one', async () => {",
        '  await read();',
        '});',
        'async function later() {',
        '  for await (const x of []) await x;',
        '}',
        "test('two', () => later());",
        '',
      ],
      'empty.test.mjs': ["import { test } from 'node:test';", 'await Promise.resolve();', ''],
      'helper.mjs': ["import { test } from 'node:test';", "test('x', () => {});", 'await 1;'],
      'notes.md': ['await nothing'],
    })
  );
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.equal(run.stdout, '');
  assert.deepEqual(named(run.stderr), [
    'slicc-lint-suites: test/integration/late.test.mjs:7:',
    'slicc-lint-suites: test/integration/late.test.mjs:9:',
    'slicc-lint-suites: test/integration/nested.test.mjs:5:',
  ]);
  assert.match(
    run.stderr,
    /late\.test\.mjs:7: a top-level await after the first test \(line 4\): node:test runs the root after\(\) hooks once the tests registered so far end.*; await above the first test$/m
  );
  assert.match(
    run.stderr,
    /nested\.test\.mjs:5: a top-level await after the first test \(line 2\)/
  );
  assert.match(run.stderr, /^slicc-lint-suites: FAIL 3 problems$/m);
});

test('a suite that does not parse is named with its line and fails', () => {
  const run = lint(tree({ 'broken.test.mjs': ["import { test } from 'node:test';", 'test(('] }));
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(
    run.stderr,
    /^slicc-lint-suites: test\/integration\/broken\.test\.mjs:2: does not parse \(.+\), so its awaits can't be checked$/m
  );
  assert.match(run.stderr, /^slicc-lint-suites: FAIL 1 problem$/m);
});

test('an empty test/integration passes with no suites counted', () => {
  const run = lint(tree({}));
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.equal(
    run.stdout,
    'slicc-lint-suites: PASS 0 suites register every test before a top-level await\n'
  );
});

const suite = (lines) => [
  "import { test } from 'node:test';",
  ...Array.from({ length: lines - 1 }, (_, i) => `test('t${i}', () => {});`),
  '',
];

test('with slicc.suiteLines, suites within the limit and excepted suites within their allowance pass, and the PASS line counts both', () => {
  const run = lint(
    tree(
      {
        'short.test.mjs': suite(5),
        'exact.test.mjs': suite(6),
        'excepted.test.mjs': suite(9),
        'shrunk.test.mjs': suite(8),
      },
      { suiteLines: { limit: 6, exceptions: { 'excepted.test.mjs': 9, 'shrunk.test.mjs': 12 } } }
    )
  );
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.equal(
    run.stdout,
    'slicc-lint-suites: PASS 4 suites register every test before a top-level await, 2 within 6 lines, 2 excepted\n'
  );
});

test('with slicc.suiteLines, a long suite, a grown or fitting exception and one for a missing suite are each named with what to do, and fail', () => {
  const unended = suite(7);
  unended.pop();
  const run = lint(
    tree(
      {
        'long.test.mjs': suite(7),
        'unended.test.mjs': unended,
        'grown.test.mjs': suite(10),
        'fits.test.mjs': suite(4),
        'helper.mjs': suite(50),
      },
      {
        suiteLines: {
          limit: 6,
          exceptions: { 'grown.test.mjs': 9, 'fits.test.mjs': 9, 'gone.test.mjs': 9 },
        },
      }
    )
  );
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.equal(run.stdout, '');
  assert.deepEqual(run.stderr.split('\n'), [
    'slicc-lint-suites: test/integration/fits.test.mjs: 4 lines fits the 6-line limit, so drop its exception from package.json slicc.suiteLines',
    'slicc-lint-suites: test/integration/grown.test.mjs: 10 lines, more than the 9 its exception in package.json slicc.suiteLines allows: an exception only shrinks, so split the file rather than grow it',
    'slicc-lint-suites: test/integration/long.test.mjs: 7 lines, over the 6-line limit (package.json slicc.suiteLines): a shard runs whole files, so split it along its describe groups into files of at most 6 lines, with shared fixtures in a helper .mjs',
    'slicc-lint-suites: test/integration/unended.test.mjs: 7 lines, over the 6-line limit (package.json slicc.suiteLines): a shard runs whole files, so split it along its describe groups into files of at most 6 lines, with shared fixtures in a helper .mjs',
    "slicc-lint-suites: test/integration/gone.test.mjs: package.json slicc.suiteLines excepts a suite that isn't here, so drop its exception",
    'slicc-lint-suites: FAIL 5 problems',
    '',
  ]);
});

test('a slicc.suiteLines that is not a limit with counted exceptions is quoted with the shape it needs, and fails', () => {
  for (const suiteLines of [
    500,
    { limit: 0 },
    { limit: 500, exceptions: ['a.test.mjs'] },
    { limit: 500, exceptions: { 'a.test.mjs': '900' } },
    { limit: 500, exceptions: { '../a.test.mjs': 900 } },
  ]) {
    const run = lint(tree({ 'a.test.mjs': suite(3) }, { suiteLines }));
    assert.equal(run.status, 1, `${JSON.stringify(suiteLines)}: ${run.stdout}${run.stderr}`);
    assert.equal(
      run.stderr,
      `slicc-lint-suites: package.json slicc.suiteLines must be { "limit": <lines>, "exceptions": { "<name>.test.mjs": <lines> } }, not ${JSON.stringify(suiteLines)}\nslicc-lint-suites: FAIL 1 problem\n`
    );
  }
});
