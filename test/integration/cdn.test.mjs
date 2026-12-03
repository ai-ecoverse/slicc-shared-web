import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { promisify } from 'node:util';

const run = promisify(execFile);
const harness = new URL('../../harness/cdn.mjs', import.meta.url).href;
const dirs = [];
after(() => Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))));

const packument = 'https://registry.npmjs.org/@ai-ecoverse%2fwasm-xxd';
const tarball = 'https://registry.npmjs.org/@ai-ecoverse/wasm-xxd/-/wasm-xxd-9.1.1850.tgz';
const script = `
const { download } = await import(process.env.HARNESS);
let calls = 0;
globalThis.fetch = async (url) => {
  calls++;
  if (process.env.UPSTREAM === 'down') throw new Error('offline');
  if (process.env.UPSTREAM === 'gone') return new Response('', { status: 404 });
  return new Response(process.env.UPSTREAM + ' ' + new URL(url).pathname.split('/').pop());
};
const urls = JSON.parse(process.env.URLS);
const bodies = [];
for (const url of [...urls, ...urls]) bodies.push(String(await download(url).catch((error) => error.message)));
console.log(JSON.stringify({ bodies, calls }));
`;

async function session(cwd, upstream, urls = [packument, tarball]) {
  const { stdout } = await run(process.execPath, ['--input-type=module', '-e', script], {
    cwd,
    env: {
      ...process.env,
      HARNESS: harness,
      UPSTREAM: upstream,
      URLS: JSON.stringify(urls),
    },
  });
  return JSON.parse(stdout);
}

test('a packument is fetched fresh each run, a tarball comes from the cache', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'slicc-cdn-'));
  dirs.push(cwd);
  const pack = '@ai-ecoverse%2fwasm-xxd';
  const tgz = 'wasm-xxd-9.1.1850.tgz';
  assert.deepEqual(await session(cwd, 'v1'), {
    bodies: [`v1 ${pack}`, `v1 ${tgz}`, `v1 ${pack}`, `v1 ${tgz}`],
    calls: 2,
  });
  assert.deepEqual(await session(cwd, 'v2'), {
    bodies: [`v2 ${pack}`, `v1 ${tgz}`, `v2 ${pack}`, `v1 ${tgz}`],
    calls: 1,
  });
  assert.deepEqual(await session(cwd, 'down'), {
    bodies: [`v2 ${pack}`, `v1 ${tgz}`, `v2 ${pack}`, `v1 ${tgz}`],
    calls: 3,
  });
  assert.deepEqual(await session(cwd, 'gone'), {
    bodies: [`404 ${packument}`, `v1 ${tgz}`, `404 ${packument}`, `v1 ${tgz}`],
    calls: 2,
  });
});

const unscoped = 'https://registry.npmjs.org/left-pad';
const unscopedTarball = 'https://registry.npmjs.org/left-pad/-/left-pad-1.3.0.tgz';

for (const urls of [
  [unscopedTarball, unscoped],
  [unscoped, unscopedTarball],
]) {
  test(`an unscoped packument and its tarball both cache, ${urls[0] === unscoped ? 'packument' : 'tarball'} first`, async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'slicc-cdn-'));
    dirs.push(cwd);
    const names = urls.map((url) => `v1 ${new URL(url).pathname.split('/').pop()}`);
    assert.deepEqual(await session(cwd, 'v1', urls), { bodies: [...names, ...names], calls: 2 });
    const again = urls.map((url) => (url === unscoped ? 'v2 left-pad' : 'v1 left-pad-1.3.0.tgz'));
    assert.deepEqual(await session(cwd, 'v2', urls), { bodies: [...again, ...again], calls: 1 });
    assert.deepEqual(await session(cwd, 'down', urls), { bodies: [...again, ...again], calls: 3 });
  });
}

test('a packument cached where its tarball directory goes is a miss, and is replaced', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'slicc-cdn-'));
  dirs.push(cwd);
  const registry = join(cwd, 'node_modules/.cache/slicc-harness/cdn/registry.npmjs.org');
  await mkdir(registry, { recursive: true });
  await writeFile(join(registry, 'left-pad'), 'old left-pad');
  const urls = [unscoped, unscopedTarball];
  assert.deepEqual(await session(cwd, 'down', urls), {
    bodies: ['offline', 'offline', 'offline', 'offline'],
    calls: 12,
  });
  const names = ['v1 left-pad', 'v1 left-pad-1.3.0.tgz'];
  assert.deepEqual(await session(cwd, 'v1', urls), { bodies: [...names, ...names], calls: 2 });
});

test('downloads racing to replace an old packument file all succeed', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'slicc-cdn-'));
  dirs.push(cwd);
  const registry = join(cwd, 'node_modules/.cache/slicc-harness/cdn/registry.npmjs.org');
  await mkdir(registry, { recursive: true });
  await writeFile(join(registry, 'left-pad'), 'old left-pad');
  const { stdout } = await run(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `const { download } = await import(process.env.HARNESS);
globalThis.fetch = async (url) => new Response(new URL(url).pathname.split('/').pop());
const urls = ['1.1.0', '1.2.0', '1.3.0'].map((v) => 'https://registry.npmjs.org/left-pad/-/left-pad-' + v + '.tgz');
const bodies = await Promise.all(urls.map((url) => download(url).then(String, (error) => error.message)));
console.log(JSON.stringify(bodies));`,
    ],
    { cwd, env: { ...process.env, HARNESS: harness } }
  );
  assert.deepEqual(JSON.parse(stdout), [
    'left-pad-1.1.0.tgz',
    'left-pad-1.2.0.tgz',
    'left-pad-1.3.0.tgz',
  ]);
});

const intercept = `
const { cdn } = await import(process.env.HARNESS);
globalThis.fetch = async () =>
  process.env.STATUS === 'down' ? Promise.reject(new Error('offline')) : new Response('', { status: Number(process.env.STATUS) });
const sent = [];
let handler;
const cdp = { on: (fn) => { handler = fn; }, send: async (method, params) => { sent.push({ method, ...params }); } };
await cdn(cdp, ['https://registry.npmjs.org/']);
await handler({ method: 'Fetch.requestPaused', params: { requestId: 'r1', request: { url: process.env.URL } } });
console.log(JSON.stringify(sent.filter(({ method }) => method !== 'Fetch.enable')));
`;

async function intercepted(status, url) {
  const cwd = await mkdtemp(join(tmpdir(), 'slicc-cdn-'));
  dirs.push(cwd);
  const { stdout } = await run(process.execPath, ['--input-type=module', '-e', intercept], {
    cwd,
    env: { ...process.env, HARNESS: harness, STATUS: status, URL: url },
  });
  return JSON.parse(stdout);
}

const attestation =
  'https://registry.npmjs.org/-/npm/v1/attestations/@ai-ecoverse%2fwasix-ruby@3.4.11-24';

test('a 4xx from npm reaches the page as that status, as npm answers it, not as a network failure', async () => {
  const cors = [{ name: 'access-control-allow-origin', value: '*' }];
  assert.deepEqual(await intercepted('404', attestation), [
    { method: 'Fetch.fulfillRequest', requestId: 'r1', responseCode: 404, responseHeaders: cors },
  ]);
  assert.deepEqual(await intercepted('403', tarball), [
    { method: 'Fetch.fulfillRequest', requestId: 'r1', responseCode: 403, responseHeaders: cors },
  ]);
});

test('npm unreachable or a 5xx with nothing cached still fails the request', async () => {
  for (const status of ['down', '503'])
    assert.deepEqual(await intercepted(status, attestation), [
      { method: 'Fetch.failRequest', requestId: 'r1', errorReason: 'Failed' },
    ]);
});

test('a test process lists each tarball and versioned CDN file it served once, in SLICC_TEST_DOWNLOADS', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'slicc-cdn-'));
  dirs.push(cwd);
  const list = join(cwd, 'shard.downloads');
  const versioned = 'https://cdn.jsdelivr.net/npm/@scope/tar@1.2.3-beta.1/dist/index.js';
  const urls = [
    packument,
    tarball,
    versioned,
    'https://cdn.jsdelivr.net/npm/modern-tar@latest/dist/web/index.js',
    'https://cdn.jsdelivr.net/npm/modern-tar@0.8.6',
    'https://raw.githubusercontent.com/ai-ecoverse/homescoop/main/certification-exceptions.json',
    `${tarball}?cache=no`,
  ];
  const listed = async (upstream) => {
    const { stdout } = await run(process.execPath, ['--input-type=module', '-e', script], {
      cwd,
      env: {
        ...process.env,
        HARNESS: harness,
        UPSTREAM: upstream,
        URLS: JSON.stringify(urls),
        SLICC_TEST_DOWNLOADS: list,
      },
    });
    return JSON.parse(stdout);
  };
  assert.equal((await listed('v1')).calls, 7);
  assert.equal(await readFile(list, 'utf8'), `${tarball}\n${versioned}\n`);
  assert.equal((await listed('down')).calls, 3);
  assert.equal(await readFile(list, 'utf8'), `${tarball}\n${versioned}\n`.repeat(2));
  await rm(join(cwd, 'node_modules'), { recursive: true });
  await rm(list);
  await listed('gone');
  assert.equal(await readFile(list, 'utf8').catch((error) => error.code), 'ENOENT');
});

const racing = `
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
const { rename, writeFile } = fs;
const waiting = [];
fs.rename = async (...args) => {
  if (process.env.FAIL === 'rename' && waiting.length === 0) {
    waiting.push(null);
    throw Object.assign(new Error('EACCES: rename refused'), { code: 'EACCES' });
  }
  await new Promise((resolve) => {
    const timer = setTimeout(resolve, 2000);
    waiting.push(() => { clearTimeout(timer); resolve(); });
    if (waiting.filter(Boolean).length === Number(process.env.COUNT)) for (const go of waiting) go?.();
  });
  return rename(...args);
};
fs.writeFile = async (file, body, ...rest) => {
  await writeFile(file, body, ...rest);
  if (process.env.FAIL === 'write' && !fs.failed) {
    fs.failed = true;
    throw Object.assign(new Error('ENOSPC: disk full'), { code: 'ENOSPC' });
  }
};
syncBuiltinESMExports();
const { cdn, download } = await import(process.env.HARNESS);
let calls = 0;
globalThis.fetch = async (url) => {
  calls++;
  return new Response('body of ' + new URL(url).pathname.split('/').pop());
};
const sent = [];
let handler;
const cdp = { on: (fn) => { handler = fn; }, send: async (method, params) => { sent.push({ method, ...params }); } };
await cdn(cdp, ['https://registry.npmjs.org/']);
const url = process.env.URL;
const first = process.env.FAIL ? [String(await download(url).catch((error) => error.message))] : [];
const ids = Array.from({ length: Number(process.env.COUNT) }, (_, i) => 'r' + i);
await Promise.all(ids.map((requestId) => handler({ method: 'Fetch.requestPaused', params: { requestId, request: { url } } })));
const answers = sent.filter(({ method }) => method !== 'Fetch.enable').map(({ method, requestId, responseCode, body }) =>
  [method, requestId, responseCode, body && Buffer.from(body, 'base64').toString()]);
console.log(JSON.stringify({ first, answers: answers.sort((a, b) => a[1].localeCompare(b[1])), calls }));
`;

async function race(fail, count = 4) {
  const cwd = await mkdtemp(join(tmpdir(), 'slicc-cdn-'));
  dirs.push(cwd);
  const list = join(cwd, 'shard.downloads');
  const { stdout } = await run(process.execPath, ['--input-type=module', '-e', racing], {
    cwd,
    env: {
      ...process.env,
      HARNESS: harness,
      URL: unscopedTarball,
      COUNT: String(count),
      FAIL: fail,
      SLICC_TEST_DOWNLOADS: list,
    },
  });
  const dir = join(cwd, 'node_modules/.cache/slicc-harness/cdn/registry.npmjs.org/left-pad/-');
  const cached = await readdir(dir);
  const body = await readFile(join(dir, 'left-pad-1.3.0.tgz'), 'utf8');
  return { ...JSON.parse(stdout), cached, body, listed: await readFile(list, 'utf8') };
}

function served(count) {
  return Array.from({ length: count }, (_, i) => [
    'Fetch.fulfillRequest',
    `r${i}`,
    200,
    'body of left-pad-1.3.0.tgz',
  ]);
}

test('paused requests for one uncached tarball, downloaded at once in one process, are all served and cache it once', async () => {
  assert.deepEqual(await race(''), {
    first: [],
    answers: served(4),
    calls: 4,
    cached: ['left-pad-1.3.0.tgz'],
    body: 'body of left-pad-1.3.0.tgz',
    listed: `${unscopedTarball}\n`,
  });
});

for (const fail of ['write', 'rename']) {
  test(`a download whose cache ${fail} fails leaves no partial file, and the next downloads of it succeed`, async () => {
    const { first, ...rest } = await race(fail, 3);
    assert.match(first[0], fail === 'write' ? /ENOSPC/ : /EACCES/);
    assert.deepEqual(rest, {
      answers: served(3),
      calls: 4,
      cached: ['left-pad-1.3.0.tgz'],
      body: 'body of left-pad-1.3.0.tgz',
      listed: `${unscopedTarball}\n`,
    });
  });
}
