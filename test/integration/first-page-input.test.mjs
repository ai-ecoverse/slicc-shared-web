import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch } from '@ai-ecoverse/slicc-shared-web/harness';

const chrome = await launch({ roots: [['/', 'test/integration/page/']], isolated: true });
after(() => chrome.close());

test('the first page of a fresh browser has focus and takes keyboard input, so it is no different from a later one', async (t) => {
  const page = await chrome.page(t);
  await page.goto('/');
  await page.until(() => document.activeElement?.id === 'field');
  assert.equal(await page.evaluate(() => document.hasFocus()), true);
  await page.type('first');
  await page.press('Enter');
  assert.equal(await page.evaluate(() => document.querySelector('#field').value), 'first');
  const second = await page.tab();
  await second.goto('/');
  assert.equal(await second.evaluate(() => document.hasFocus()), true);
  assert.equal(
    await page.evaluate(() => document.hasFocus()),
    true,
    'a tab behind another still counts as focused'
  );
});

test('by default a tab behind another, and the tab a popup covers, stay visible, focused and drawing', async (t) => {
  const back = await chrome.page(t);
  await back.goto('/');
  const front = await back.tab();
  await front.goto('/');
  await front.send('Page.bringToFront');
  const opened = chrome.cdp.waitEvent(
    'Target.attachedToTarget',
    ({ params }) => params.targetInfo.type === 'page' && Boolean(params.targetInfo.openerId)
  );
  await front.send('Runtime.evaluate', {
    expression: "window.open('/plain.html', '_blank')",
    userGesture: true,
  });
  const { params } = await opened;
  const popup = async (fn) => {
    const { result } = await chrome.cdp.send(
      'Runtime.evaluate',
      { expression: `(${fn})()`, awaitPromise: true, returnByValue: true },
      params.sessionId
    );
    return result.value;
  };
  const state = () =>
    new Promise((resolve) => {
      let frames = 0;
      const step = () => {
        frames += 1;
        requestAnimationFrame(step);
      };
      requestAnimationFrame(step);
      setTimeout(
        () =>
          resolve({
            visible: document.visibilityState === 'visible',
            focused: document.hasFocus(),
            drawing: frames > 0,
          }),
        1000
      );
    });
  const all = { visible: true, focused: true, drawing: true };
  assert.deepEqual(await popup(state), all, 'the popup the page opened');
  assert.deepEqual(await front.evaluate(state), all, 'the tab the popup covers');
  assert.deepEqual(await back.evaluate(state), all, 'the tab behind another');
});

test('focus emulation is on for every page, and off when realistic or focused: false leaves focus to the window manager', async () => {
  const { commands } = await import('../../harness/recorder.mjs');
  const emulated = (list) =>
    list.some(
      ([method, params]) => method === 'Emulation.setFocusEmulationEnabled' && params.enabled
    );
  assert.equal(emulated(commands({ type: 'page', url: 'about:blank' })), true);
  assert.equal(emulated(commands({ type: 'page', url: 'about:blank' }, { focused: false })), false);
  assert.equal(emulated(commands({ type: 'worker', url: 'http://x/w.js' })), false);
});
