import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch } from '@ai-ecoverse/slicc-shared-web/harness';

const chrome = await launch({
  roots: [['/', 'test/integration/page/']],
  isolated: true,
  focused: false,
});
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

test('with focused: false a tab behind another is hidden, has no focus and draws no frames, as before focus emulation', async (t) => {
  const back = await chrome.page(t);
  await back.goto('/');
  const front = await back.tab();
  await front.goto('/');
  await front.send('Page.bringToFront');
  assert.equal(await back.until(() => document.visibilityState === 'hidden'), true);
  assert.equal(await back.evaluate(() => document.hasFocus()), false);
  assert.equal(await back.evaluate(frames), 0);
  assert.equal(await front.evaluate(() => document.visibilityState), 'visible');
  assert.ok((await front.evaluate(frames)) > 0);
  await back.send('Page.bringToFront');
  assert.equal(await back.until(() => document.visibilityState === 'visible'), true);
  assert.deepEqual(back.errors, []);
  assert.deepEqual(front.errors, []);
});
