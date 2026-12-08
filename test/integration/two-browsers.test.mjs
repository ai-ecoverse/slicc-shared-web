import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const harness = new URL('../../harness/index.mjs', import.meta.url).href;
const setup = fileURLToPath(new URL('../../harness/global.mjs', import.meta.url));
const fixture = realpathSync(await mkdtemp(join(tmpdir(), 'slicc-two-browsers-')));
after(() => rm(fixture, { recursive: true, force: true }));

const { NODE_TEST_CONTEXT: _, NODE_OPTIONS: __, ...env } = process.env;

const spin = (name) =>
  `function spin${name}() {\n  const end = performance.now() + 60;\n  let n = 0;\n  while (performance.now() < end) n += 1;\n  return n;\n}\nconsole.log('ran ${name}', spin${name}() > 0);\n`;
const html = (name) =>
  `<!doctype html>\n<html lang="en">\n<head><meta charset="utf-8"><title>${name}</title></head>\n<body><script src="${name}.js"></script></body>\n</html>\n`;
const opening = (options) =>
  `await launch({ coverage: ['/'], profile: true, extension: false, ${options} })`;
const visit = (browser, name) =>
  `  const ${browser}Page = await ${browser}.page(t);\n  await ${browser}Page.goto('/${name}.html');\n  dirs.push(${browser}Page.dir.href);\n`;
const suite = (body) =>
  `import { writeFileSync } from 'node:fs';\nimport { after, test } from 'node:test';\nconst { launch } = await import(${JSON.stringify(harness)});\nconst dirs = [];\nafter(() => writeFileSync(new URL(\`../\${process.pid}.dirs\`, import.meta.url), JSON.stringify(dirs)));\n${body}`;

const files = {
  'package.json': JSON.stringify({ name: 'fixture', private: true, type: 'module' }),
  'src/a.js': spin('A'),
  'src/b.js': spin('B'),
  'src/c.js': spin('C'),
  'src/d.js': spin('D'),
  'src/a.html': html('a'),
  'src/b.html': html('b'),
  'src/c.html': html('c'),
  'src/d.html': html('d'),
  'test/one.test.mjs': suite(
    `const first = ${opening('')};\nconst second = ${opening('')};\nconst guest = ${opening("name: 'Guest Browser'")};\nafter(() => Promise.all([first.close(), second.close(), guest.close()]));\ntest('two browsers', async (t) => {\n${visit('first', 'a')}${visit('second', 'b')}});\ntest('a named browser', async (t) => {\n${visit('first', 'a')}${visit('guest', 'c')}});\n`
  ),
  'test/a-b.test.mjs': suite(
    `const only = ${opening('')};\nafter(() => only.close());\ntest('c', async (t) => {\n${visit('only', 'c')}});\n`
  ),
  'test/a.test.mjs': suite(
    `const only = ${opening('')};\nafter(() => only.close());\ntest('b c', async (t) => {\n${visit('only', 'd')}});\n`
  ),
};

async function run() {
  for (const [path, body] of Object.entries(files)) {
    await mkdir(dirname(join(fixture, path)), { recursive: true });
    await writeFile(join(fixture, path), body);
  }
  const args = [
    '--test',
    `--test-global-setup=${setup}`,
    'test/one.test.mjs',
    'test/a-b.test.mjs',
    'test/a.test.mjs',
  ];
  const child = spawn(process.execPath, args, { cwd: fixture, env, stdio: 'pipe' });
  let output = '';
  child.stdout.on('data', (chunk) => {
    output += chunk;
  });
  child.stderr.on('data', (chunk) => {
    output += chunk;
  });
  const code = await new Promise((resolve) => child.once('exit', resolve));
  return { code, output };
}

const artifact = (path) => new URL(`artifacts/${path}`, pathToFileURL(`${fixture}/`)).href;
const read = (path) => readFile(join(fixture, 'artifacts', path), 'utf8');

test('every browser keeps its coverage, hotspots and diagnostics, in this process or another', async () => {
  const { code, output } = await run();
  assert.equal(code, 0, output);
  const lcov = await readFile(join(fixture, 'coverage', 'lcov.info'), 'utf8');
  for (const file of ['a.js', 'b.js', 'c.js', 'd.js']) {
    const record = lcov.split('end_of_record').find((part) => part.includes(`SF:src/${file}\n`));
    assert.ok(record, `${file} missing from lcov`);
    assert.match(record, /^LH:[1-9]/m, `${file} lost its coverage:\n${record}`);
  }
  const hotspots = await read('hotspots.md');
  for (const name of ['A', 'B', 'C', 'D']) {
    assert.match(hotspots, new RegExp(`src/${name.toLowerCase()}\\.js:\\d+ spin${name}`), hotspots);
  }
  const listed = (await readdir(fixture)).filter((name) => name.endsWith('.dirs'));
  const dirs = [];
  for (const name of listed) dirs.push(...JSON.parse(await readFile(join(fixture, name), 'utf8')));
  assert.deepEqual(
    dirs.sort(),
    [
      artifact('a-b/c/'),
      artifact('a/b-c/'),
      artifact('one/a-named-browser/'),
      artifact('one/a-named-browser/guest-browser/'),
      artifact('one/two-browsers/'),
      artifact('one/two-browsers/browser-2/'),
    ].sort()
  );
  const logs = [
    ['one/two-browsers/', 'ran A'],
    ['one/two-browsers/browser-2/', 'ran B'],
    ['one/a-named-browser/', 'ran A'],
    ['one/a-named-browser/guest-browser/', 'ran C'],
    ['a-b/c/', 'ran C'],
    ['a/b-c/', 'ran D'],
  ];
  for (const [dir, line] of logs) {
    assert.match(await read(`${dir}console.log`), new RegExp(`^page: log ${line} true$`, 'm'), dir);
    const kept = await readdir(join(fixture, 'artifacts', dir));
    for (const file of ['tab-1.png', 'targets.log', 'chrome-stderr.log']) {
      assert.ok(kept.includes(file), `${dir}: ${kept}`);
    }
  }
  assert.deepEqual((await readdir(join(fixture, 'artifacts', 'a', 'b-c'))).sort(), [
    '001-page.cpuprofile',
    'chrome-stderr.log',
    'console.log',
    'tab-1.png',
    'targets.log',
  ]);
});
