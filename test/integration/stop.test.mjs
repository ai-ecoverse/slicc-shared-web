import assert from 'node:assert/strict';
import { readdir } from 'node:fs/promises';
import { after, test } from 'node:test';
import { launch } from '@ai-ecoverse/slicc-shared-web/harness';
import { DUMP_WAIT } from '../../harness/dumps.mjs';

const roots = [['/', 'test/integration/stop/']];
const chrome = await launch({ roots, args: ['--js-flags=--max-old-space-size=128'] });
after(() => chrome.close());
const artifacts = new URL('../../artifacts/stop/', import.meta.url);

async function controlled(t) {
  const workers = [];
  const off = chrome.cdp.on(({ method, params }) => {
    if (method === 'Target.attachedToTarget' && params.targetInfo.type === 'service_worker')
      workers.push(params.sessionId);
  });
  const page = await chrome.page(t);
  await page.goto('/');
  await page.evaluate(async () => {
    await navigator.serviceWorker.register('/sw.js');
    await navigator.serviceWorker.ready;
  });
  await page.until(() => !!navigator.serviceWorker.controller);
  off();
  return { page, worker: workers[0] };
}

async function stopped(worker, reported, ms) {
  const { params } = await chrome.cdp.waitEvent(
    'Harness.targetCrashed',
    ({ sessionId }) => sessionId === worker,
    ms
  );
  assert.match(
    params.reason,
    /^service worker renderer crashed at http:\/\/127\.0\.0\.1:\d+\/sw\.js/
  );
  await assert.rejects(
    chrome.cdp.send('Runtime.evaluate', { expression: '1' }, worker),
    /^Error: Runtime\.evaluate: service worker renderer crashed at /
  );
  reported.push(params.reason);
}

const dumps = async (name) =>
  (await readdir(new URL(`${name}/`, artifacts))).filter((file) => file.endsWith('.dmp'));

test('a service worker left stopped fails its calls, and its test ends without waiting for a crash dump', async (t) => {
  const reported = [];
  let ended = null;
  await t.test('stops its service worker', async (st) => {
    const { page, worker } = await controlled(st);
    await page.send('ServiceWorker.enable');
    const reporting = stopped(worker, reported, 5000);
    await page.send('ServiceWorker.stopAllWorkers');
    await reporting;
    ended = Date.now();
  });
  const teardown = Date.now() - ended;
  assert.equal(reported.length, 1);
  assert.ok(teardown < DUMP_WAIT, `teardown took ${teardown} ms`);
  assert.deepEqual(await dumps('stops-its-service-worker'), []);
});

test('a service worker that runs out of memory fails its calls, and its test keeps the crash dump', async (t) => {
  const reported = [];
  const renderers = [];
  const off = chrome.cdp.on(({ method, params }) => {
    if (method === 'Target.targetCrashed') renderers.push(params);
  });
  t.after(off);
  await t.test('exhausts its service worker', async (st) => {
    const { page, worker } = await controlled(st);
    assert.equal(await page.evaluate(() => fetch('/exhaust').then((r) => r.text())), 'exhausting');
    const reporting = stopped(worker, reported, 30000);
    await page.close();
    await reporting;
  });
  assert.equal(reported.length, 1);
  assert.deepEqual(renderers, []);
  assert.equal((await dumps('exhausts-its-service-worker')).length, 1);
});
