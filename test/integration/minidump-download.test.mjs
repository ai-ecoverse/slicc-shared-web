import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { stackwalk } from '../../bin/slicc-minidump.mjs';

const target = 'fake-target';
const scratch = mkdtempSync(join(tmpdir(), 'slicc-minidump-'));
const folder = join(scratch, 'src', `minidump-stackwalk-${target}`);
mkdirSync(folder, { recursive: true });
writeFileSync(join(folder, 'minidump-stackwalk'), '#!/bin/sh\necho fake\n');
chmodSync(join(folder, 'minidump-stackwalk'), 0o755);
execFileSync('tar', [
  '-cJf',
  join(scratch, 'good.tar.xz'),
  '-C',
  join(scratch, 'src'),
  `minidump-stackwalk-${target}`,
]);
const good = await readFile(join(scratch, 'good.tar.xz'));
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');

let answers = [];
let requests = 0;
const server = createServer((request, response) => {
  requests += 1;
  const answer = answers.shift() ?? answers.last;
  answer(request, response);
});
let url;
before(async () => {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${server.address().port}/minidump-stackwalk-${target}.tar.xz`;
});
after(() => {
  server.closeAllConnections();
  server.close();
  rmSync(scratch, { recursive: true, force: true });
});

const status =
  (code, body = '') =>
  (_request, response) => {
    response.writeHead(code, { 'content-type': 'text/plain' });
    response.end(body);
  };
const serve = (bytes) => (_request, response) => {
  response.writeHead(200, { 'content-length': bytes.length });
  response.end(bytes);
};
const cut = (bytes) => (_request, response) => {
  response.writeHead(200, { 'content-length': bytes.length });
  response.write(bytes.subarray(0, 64));
  setTimeout(() => response.socket.destroy(), 20);
};
const reset = (request) => request.socket.destroy();
const hang = () => {};

function plan(list, rest = list.at(-1)) {
  answers = [...list];
  answers.last = rest;
  requests = 0;
}

function options(extra = {}) {
  const waits = [];
  const cache = mkdtempSync(join(scratch, 'cache-'));
  return {
    waits,
    cache,
    build: [target, sha(good)],
    url,
    wait: async (ms) => {
      waits.push(ms);
    },
    ...extra,
  };
}

const trusted = (cache) =>
  existsSync(join(cache, `minidump-stackwalk-${target}`, 'minidump-stackwalk'));

test('a 618, a reset and a cut-off body are retried with backoff, then the download succeeds', async () => {
  plan([status(618, 'jwt:expired'), reset, cut(good), serve(good)]);
  const run = options();
  const binary = await stackwalk(run);
  assert.equal(requests, 4);
  assert.deepEqual(run.waits, [1000, 2000, 4000]);
  assert.equal(binary, join(run.cache, `minidump-stackwalk-${target}`, 'minidump-stackwalk'));
  assert.equal(execFileSync(binary, { encoding: 'utf8' }), 'fake\n');
  assert.deepEqual(readdirSync(run.cache), [`minidump-stackwalk-${target}`]);
  assert.equal(await stackwalk({ ...run, url: 'http://127.0.0.1:1/unused' }), binary);
});

test('a 404 fails at once, naming the URL, the status and one attempt', async () => {
  plan([status(404, 'Not Found')]);
  const run = options();
  await assert.rejects(stackwalk(run), (error) => {
    assert.equal(error.message, `${url}: HTTP 404 (Not Found) after 1 attempt`);
    return true;
  });
  assert.equal(requests, 1);
  assert.deepEqual(run.waits, []);
  assert.equal(trusted(run.cache), false);
});

test('a sha256 mismatch fails at once and caches nothing', async () => {
  const other = Buffer.concat([good, Buffer.from('x')]);
  plan([serve(other)]);
  const run = options();
  await assert.rejects(stackwalk(run), (error) => {
    assert.equal(error.message, `${url}: sha256 ${sha(other)}, expected ${sha(good)}`);
    return true;
  });
  assert.equal(requests, 1);
  assert.deepEqual(run.waits, []);
  assert.deepEqual(readdirSync(run.cache), []);
});

test('a transient status every time gives up after the attempts, naming the last status', async () => {
  plan([status(503), status(618, 'jwt:expired')]);
  const run = options();
  await assert.rejects(stackwalk(run), (error) => {
    assert.equal(error.message, `${url}: HTTP 618 (jwt:expired) after 5 attempts`);
    return true;
  });
  assert.equal(requests, 5);
  assert.deepEqual(run.waits, [1000, 2000, 4000, 8000]);
  assert.equal(trusted(run.cache), false);
});

test('a 618 behind a redirect names the host that answered it', async () => {
  const asset = `${url.replace(/\/[^/]*$/, '')}/asset`;
  const moved = (request, response) => {
    if (request.url === '/asset') return status(618, 'jwt:expired')(request, response);
    response.writeHead(302, { location: asset });
    response.end();
  };
  plan([moved]);
  const run = options({ attempts: 2 });
  await assert.rejects(stackwalk(run), (error) => {
    const host = new URL(url).host;
    assert.equal(error.message, `${url}: HTTP 618 from ${host} (jwt:expired) after 2 attempts`);
    return true;
  });
  assert.equal(requests, 4);
  assert.deepEqual(run.waits, [1000]);
});

test('an answer that never comes is cut off, and the whole download stays inside its budget', async () => {
  plan([hang]);
  const run = options({ timeout: 200, budget: 1500, wait: undefined });
  const started = Date.now();
  await assert.rejects(stackwalk(run), (error) => {
    assert.match(
      error.message,
      new RegExp(`^${url.replaceAll('.', '\\.')}: timed out after \\d+ ms after [1-3] attempts?$`)
    );
    return true;
  });
  assert.ok(Date.now() - started < 3000, `${Date.now() - started} ms`);
  assert.equal(trusted(run.cache), false);
});

test('an archive that does not extract leaves nothing a later run trusts', async () => {
  const broken = Buffer.from('not an xz archive');
  plan([serve(broken)]);
  const run = options({ build: [target, sha(broken)] });
  await assert.rejects(stackwalk(run));
  assert.deepEqual(readdirSync(run.cache), []);
  plan([serve(good)]);
  const binary = await stackwalk({ ...run, build: [target, sha(good)] });
  assert.equal(execFileSync(binary, { encoding: 'utf8' }), 'fake\n');
});

test('a folder left without its binary by an earlier, interrupted run is replaced', async () => {
  plan([serve(good)]);
  const run = options();
  mkdirSync(join(run.cache, `minidump-stackwalk-${target}`));
  writeFileSync(join(run.cache, `minidump-stackwalk-${target}`, 'README.md'), 'partial');
  const binary = await stackwalk(run);
  assert.equal(execFileSync(binary, { encoding: 'utf8' }), 'fake\n');
  assert.equal(requests, 1);
});

test('without a URL it fetches the pinned release asset, through the fetch it is given', async () => {
  const seen = [];
  const run = options({
    url: undefined,
    fetcher: async (asked, init) => {
      seen.push([asked, init.signal instanceof AbortSignal]);
      return seen.length === 1 ? new Response('jwt:expired', { status: 503 }) : new Response(good);
    },
  });
  const binary = await stackwalk(run);
  const asset = `https://github.com/rust-minidump/rust-minidump/releases/download/v0.27.0/minidump-stackwalk-${target}.tar.xz`;
  assert.deepEqual(seen, [
    [asset, true],
    [asset, true],
  ]);
  assert.equal(execFileSync(binary, { encoding: 'utf8' }), 'fake\n');
});
