import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { importsOf, stubImport } from '../../unit/stub-import.mjs';

const here = (path) => new URL(`./stub-import/${path}`, import.meta.url);

test('stubImport runs an entry module with every import replaced: overrides by name, wrapped real modules, chainable stubs that await and iterate as nothing, stubbed browser globals, and side-effect imports that never run', async () => {
  const { loading } = await stubImport({
    entry: here('entry.mjs'),
    load: () => import('./stub-import/entry.mjs'),
    globals: { location: new URL('http://localhost:8080/os/') },
    modules: {
      './decide.mjs': { decide: () => false },
      './real.mjs': (real) => ({ ...real, real: (n) => real.real(n) + 1 }),
    },
    until: () => globalThis.stubImportSeen !== undefined,
  });
  assert.deepEqual(globalThis.stubImportSeen, {
    ready: 'function',
    made: 'function',
    version: 'function',
    confirm: 'function',
    real: 21,
    other: 'other',
    side: 'function',
    dataset: 'function',
    text: '',
    number: 1,
    has: true,
    built: 'function',
    set: true,
  });
  assert.equal((await loading).value, 1);
  assert.equal(
    globalThis.document,
    undefined,
    'the browser globals are gone once the entry finishes'
  );
});

test('stubImport wraps an installed package resolved from the entry, and reads names from an import with comments or a string name', async () => {
  await stubImport({
    entry: here('packages.mjs'),
    load: () => import('./stub-import/packages.mjs'),
    modules: { acorn: (real) => ({ ...real, parse: (code) => `wrapped ${code}` }) },
    until: () => globalThis.stubImportPackages !== undefined,
  });
  assert.deepEqual(globalThis.stubImportPackages, {
    parsed: 'wrapped 1',
    version: 'string',
    kebab: 'function',
  });
});

test('stubImport runs an entry whose import declaration carries comments', async () => {
  const file = join(mkdtempSync(join(tmpdir(), 'stub-import-')), 'commented.mjs');
  writeFileSync(
    file,
    [
      'import {',
      '  start, // starts the page',
      '  /* the stop */ stop,',
      "} from 'no-such-package';",
      '',
      'start();',
      'globalThis.stubImportCommented = typeof stop;',
      '',
    ].join('\n')
  );
  const entry = pathToFileURL(file);
  await stubImport({
    entry,
    load: () => import(entry.href),
    until: () => globalThis.stubImportCommented !== undefined,
  });
  assert.equal(globalThis.stubImportCommented, 'function');
});

test('stubImport says how the entry failed when it throws before the wait is met, and puts the globals back', async () => {
  await assert.rejects(
    stubImport({
      entry: here('fails.mjs'),
      load: () => import('./stub-import/fails.mjs'),
      until: () => false,
    }),
    /fails\.mjs stopped before the wait was met: Error: the entry failed on purpose/
  );
  assert.equal(globalThis.document, undefined);
});

test('stubImport gives up after its limit when the wait is never met, and puts the globals back', async () => {
  await assert.rejects(
    stubImport({
      entry: here('hangs.mjs'),
      load: () => import('./stub-import/hangs.mjs'),
      until: () => false,
      ms: 200,
    }),
    /hangs\.mjs didn't meet the wait in 200 ms/
  );
  assert.equal(globalThis.document, undefined);
});

test('stubImport refuses an entry it already imported, since a module runs once per process', async () => {
  await assert.rejects(
    stubImport({ entry: here('hangs.mjs'), load: () => import('./stub-import/hangs.mjs') }),
    /hangs\.mjs was already imported/
  );
});

test('an entry that starts an interval and never finishes still lets its test process exit', () => {
  const run = spawnSync(process.execPath, [fileURLToPath(here('run-timer.mjs'))], {
    encoding: 'utf8',
    timeout: 30000,
  });
  assert.equal(run.signal, null, `the process was killed after 30 s: ${run.stderr}`);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout.trim(), 'waited');
});

test('importsOf reads the names an entry takes from each module: named, aliased, default, and a namespace’s members and destructured names', () => {
  const found = importsOf(
    [
      "import one, { two, three as four } from './a.js';",
      "import './side-effect.js';",
      "import * as ns from 'pkg';",
      "import { 'kebab-name' as kebab, twelve } from './c.js';",
      "ns['eleven']();",
      "import {\n  five, // the fifth\n  six,\n} from './b.js';",
      'const { seven, eight: nine } = ns;',
      'ns.ten();',
    ].join('\n')
  );
  assert.deepEqual(
    Object.fromEntries([...found].map(([spec, names]) => [spec, [...names].sort()])),
    {
      './a.js': ['default', 'three', 'two'],
      pkg: ['eight', 'eleven', 'seven', 'ten'],
      './b.js': ['five', 'six'],
      './c.js': ['kebab-name', 'twelve'],
      './side-effect.js': [],
    }
  );
});

test('importsOf strips TypeScript types from a .ts or .mts entry before it reads the imports', () => {
  const found = importsOf(
    "import { start } from './page.js';\nconst size: number = 1;\n",
    'entry.mts'
  );
  assert.deepEqual(Object.fromEntries([...found].map(([spec, names]) => [spec, [...names]])), {
    './page.js': ['start'],
  });
});
