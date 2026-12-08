import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch } from '@ai-ecoverse/slicc-shared-web/harness';

const chrome = await launch({
  roots: [['/', 'test/integration/page/']],
  isolated: true,
  realistic: true,
  focused: true,
});
after(() => chrome.close());

test('a realistic browser leaves focus to the window manager even with focused: true: a tab behind another one loses it', async (t) => {
  const page = await chrome.page(t);
  await page.goto('/');
  const second = await page.tab();
  await second.goto('/');
  await second.send('Page.bringToFront');
  assert.equal(await page.until(() => document.hasFocus() === false), true);
});
