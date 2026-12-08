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

test('focus emulation is on for every page, and off when realistic leaves focus to the window manager', async () => {
  const { commands } = await import('../../harness/recorder.mjs');
  const emulated = (list) =>
    list.some(
      ([method, params]) => method === 'Emulation.setFocusEmulationEnabled' && params.enabled
    );
  assert.equal(emulated(commands({ type: 'page', url: 'about:blank' })), true);
  assert.equal(emulated(commands({ type: 'page', url: 'about:blank' }, { focused: false })), false);
  assert.equal(emulated(commands({ type: 'worker', url: 'http://x/w.js' })), false);
});
