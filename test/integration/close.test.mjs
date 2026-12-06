import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { test } from 'node:test';
import { launch } from '@ai-ecoverse/slicc-shared-web/harness';

const roots = [['/', 'test/integration/page/']];

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code !== 'ESRCH';
  }
}

async function closes(t, options) {
  const chrome = await launch({ roots, coverage: [], profile: false, ...options });
  t.after(() => chrome.close());
  let seen = 0;
  void chrome.exited.then(() => {
    seen += 1;
  });
  await t.test('opens a page', async (inner) => {
    const page = await chrome.page(inner);
    await page.goto('/');
  });
  return { chrome, count: () => seen };
}

async function confirmed(chrome, count) {
  const closed = await chrome.close();
  const exit = await chrome.exited;
  assert.equal(exit.pid, chrome.pid);
  assert.deepEqual(closed, { ...exit, exited: true, dirs: [], display: null });
  assert.ok(!alive(chrome.pid), `chrome ${chrome.pid} still runs`);
  assert.ok(!existsSync(chrome.profile), 'close() removed the profile');
  assert.equal(await chrome.close(), closed, 'a second close() gives the same result');
  assert.equal(await chrome.exited, exit);
  assert.equal(count(), 1);
  return closed;
}

for (const [name, options] of [
  ['a launch with a context per test', {}],
  ['an isolated launch', { isolated: true }],
  ['a persistent launch', { persistent: true }],
  ['a launch with extensions', { extensions: ['test/integration/extension/'] }],
]) {
  test(`close() of ${name} confirms the browser's own exit`, async (t) => {
    const { chrome, count } = await closes(t, options);
    const closed = await confirmed(chrome, count);
    assert.equal(closed.code, 0);
    assert.equal(closed.signal, null);
  });
}

test('exited resolves once when the browser dies before close(), and close() confirms it', async (t) => {
  const { chrome, count } = await closes(t, {});
  process.kill(chrome.pid, 'SIGKILL');
  assert.deepEqual(await chrome.exited, { pid: chrome.pid, code: null, signal: 'SIGKILL' });
  const closed = await confirmed(chrome, count);
  assert.equal(closed.signal, 'SIGKILL');
});

test('page() after close() names close(), not the exit of the browser it closed', async (t) => {
  const chrome = await launch({ roots, coverage: [], profile: false });
  t.after(() => chrome.close());
  let page = null;
  await t.test('opens a page', async (inner) => {
    page = await chrome.page(inner);
    await page.goto('/');
  });
  await chrome.close();
  const refused = (what) => (error) => {
    assert.ok(
      error.message.startsWith(`${what}: the suite closed this browser with close() before`),
      error.message
    );
    assert.match(
      error.message,
      /a top-level after\(\) runs as soon as the tests registered so far have ended/
    );
    assert.doesNotMatch(error.message, /exited/);
    return true;
  };
  await assert.rejects(chrome.page(t), refused(`page(${JSON.stringify(t.name)})`));
  await assert.rejects(page.tab(), refused('tab()'));
  await assert.rejects(chrome.cdp.send('Target.getTargets'), refused('Target.getTargets'));
});

test('page() after the browser exits on its own still reports the exit', async (t) => {
  const chrome = await launch({ roots, coverage: [], profile: false });
  t.after(() => chrome.close());
  process.kill(chrome.pid, 'SIGKILL');
  await chrome.exited;
  await assert.rejects(
    chrome.page(t),
    /^Error: Target\.createBrowserContext: browser exited with SIGKILL/
  );
});
