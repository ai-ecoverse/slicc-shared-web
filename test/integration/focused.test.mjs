import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch } from '@ai-ecoverse/slicc-shared-web/harness';

const chrome = await launch({
  roots: [['/', 'test/integration/page/']],
  isolated: true,
  focused: true,
});
after(() => chrome.close());

test('with focused: true a tab behind another, and the tab a popup covers, stay visible, focused and drawing', async (t) => {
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
      const done = (drawing) =>
        resolve({
          visible: document.visibilityState === 'visible',
          focused: document.hasFocus(),
          drawing,
        });
      const timer = setTimeout(() => done(false), 5000);
      const step = () => {
        frames += 1;
        if (frames < 2) return requestAnimationFrame(step);
        clearTimeout(timer);
        done(true);
      };
      requestAnimationFrame(step);
    });
  const all = { visible: true, focused: true, drawing: true };
  assert.deepEqual(await popup(state), all, 'the popup the page opened');
  assert.deepEqual(await front.evaluate(state), all, 'the tab the popup covers');
  assert.deepEqual(await back.evaluate(state), all, 'the tab behind another');
});
