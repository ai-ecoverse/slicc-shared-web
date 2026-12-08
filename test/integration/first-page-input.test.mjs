import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch } from '@ai-ecoverse/slicc-shared-web/harness';
import { commandLine } from '../../harness/chrome.mjs';
import { commands } from '../../harness/recorder.mjs';

const chrome = await launch({ roots: [['/', 'test/integration/page/']], isolated: true });
after(() => chrome.close());

const frames = () =>
  new Promise((resolve) => {
    let count = 0;
    const step = () => {
      count += 1;
      requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
    setTimeout(() => resolve(count), 1000);
  });

test('the first page of a fresh browser takes keyboard input, and a tab behind another is hidden, has no focus and draws no frames', async (t) => {
  const page = await chrome.page(t);
  await page.goto('/');
  await page.until(() => document.activeElement?.id === 'field');
  assert.equal(await page.evaluate(() => document.hasFocus()), true);
  await page.type('first');
  await page.press('Enter');
  assert.equal(await page.evaluate(() => document.querySelector('#field').value), 'first');
  const second = await page.tab();
  await second.goto('/');
  await second.send('Page.bringToFront');
  assert.equal(await page.until(() => document.visibilityState === 'hidden'), true);
  assert.equal(await page.evaluate(() => document.hasFocus()), false);
  assert.equal(await page.evaluate(frames), 0);
  assert.equal(await second.evaluate(() => document.visibilityState), 'visible');
  await second.type('second');
  assert.equal(await second.evaluate(() => document.querySelector('#field').value), 'second');
});

test('every launch lets a page take input before its first frame is committed, as headless Chrome, Puppeteer and Playwright do', () => {
  for (const realistic of [false, true]) {
    for (const headless of [false, true]) {
      const line = commandLine('/p', [], [], realistic, false, headless);
      assert.ok(line.includes('--allow-pre-commit-input'), JSON.stringify({ realistic, headless }));
    }
  }
});

test('focus emulation is off by default and for workers, and on for pages only with focused: true', () => {
  const emulated = (list) =>
    list.some(
      ([method, params]) => method === 'Emulation.setFocusEmulationEnabled' && params.enabled
    );
  assert.equal(emulated(commands({ type: 'page', url: 'about:blank' })), false);
  assert.equal(emulated(commands({ type: 'page', url: 'about:blank' }, { focused: true })), true);
  assert.equal(
    emulated(commands({ type: 'worker', url: 'http://x/w.js' }, { focused: true })),
    false
  );
});
