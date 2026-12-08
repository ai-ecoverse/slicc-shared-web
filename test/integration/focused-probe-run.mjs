import { launch } from '../../harness/index.mjs';

const shard = Number(process.env.SLICC_TEST_SHARD ?? 0);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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

const long = () =>
  new Promise((resolve) => {
    const start = performance.now();
    const at = [];
    const step = (now) => {
      at.push(Math.round(now - start));
      requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
    setTimeout(
      () =>
        resolve({
          vis: document.visibilityState,
          focus: document.hasFocus(),
          frames: at.length,
          first: at[0] ?? null,
          last: at.at(-1) ?? null,
          bins: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map(
            (s) => at.filter((ms) => ms >= s * 1000 && ms < (s + 1) * 1000).length
          ),
        }),
      10000
    );
  });

const loop = () => {
  window.loopAt = [];
  const step = (now) => {
    window.loopAt.push(Math.round(now));
    requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
  return Math.round(performance.now());
};

const loopRead = (since) => {
  const after = window.loopAt.filter((ms) => ms >= since);
  let gap = 0;
  for (let i = 1; i < after.length; i++) gap = Math.max(gap, after[i] - after[i - 1]);
  return {
    vis: document.visibilityState,
    frames: after.length,
    firstAfter: after.length ? after[0] - since : null,
    gap,
    tail: Math.round(performance.now()) - (after.at(-1) ?? since),
  };
};

async function gpu(chrome) {
  const { processInfo } = await chrome.cdp.send('SystemInfo.getProcessInfo');
  return processInfo.filter((p) => p.type === 'GPU').map((p) => p.id);
}

async function trial(kind, wave, index) {
  const hooks = [];
  const t = {
    name: `${kind}-${wave}-${index}`,
    filePath: 'focused-probe.test.mjs',
    after: (fn) => hooks.push(fn),
  };
  const launched = Date.now();
  const chrome = await launch({
    roots: [['/', 'test/integration/page/']],
    isolated: true,
    focused: true,
  });
  const t0 = Date.now();
  const ms = () => Date.now() - t0;
  const row = { kind, wave, index, shard, launchMs: t0 - launched };
  try {
    row.gpu0 = await gpu(chrome).catch((e) => e.message);
    const back = await chrome.page(t);
    await back.goto('/');
    if (kind === 'loop') row.loopSince = await back.evaluate(loop);
    const front = await back.tab();
    await front.goto('/');
    const sinceFront = await back.evaluate(() => Math.round(performance.now()));
    await front.send('Page.bringToFront');
    row.frontAt = ms();
    if (kind === 'early') {
      row.earlyLong = await back.evaluate(long);
    } else {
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
      row.popupAt = ms();
      row.popup = await popup(state);
      row.frontState = await front.evaluate(state);
      row.backAt = ms();
      row.back = await back.evaluate(state);
      if (kind === 'loop') row.loop = await back.evaluate(loopRead, sinceFront);
      row.backLongAt = ms();
      row.backLong = await back.evaluate(long);
      row.frontLong = await front.evaluate(long);
    }
    row.gpu1 = await gpu(chrome).catch((e) => e.message);
  } catch (error) {
    row.error = error.message.split('\n')[0];
  } finally {
    for (const hook of hooks) await hook().catch(() => undefined);
    await chrome.close();
  }
  console.log(`PROBE ${JSON.stringify(row)}`);
}

const kinds = ['test', 'test', 'loop', 'early'];
if (process.env.PROBE_SMOKE) {
  for (const kind of ['test', 'loop', 'early']) await trial(kind, 9, 0);
  process.exit(0);
}
for (let wave = 0; wave < 2; wave++) {
  await Promise.all(kinds.flatMap((kind, k) => [0, 1, 2].map((i) => trial(kind, wave, k * 3 + i))));
}
for (let i = 0; i < 6; i++) await trial('test', 2, i);
await sleep(100);
