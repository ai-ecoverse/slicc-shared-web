import { launch } from '../../harness/index.mjs';

const shard = Number(process.env.SLICC_TEST_SHARD ?? 0);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const state = () => ({
  focus: document.hasFocus(),
  vis: document.visibilityState,
  active: document.activeElement?.id ?? null,
  value: document.querySelector('#field')?.value ?? null,
  keys: window.keys ?? 0,
});

const track = () => {
  window.keys = 0;
  window.addEventListener(
    'keydown',
    () => {
      window.keys += 1;
    },
    true
  );
};

const emulate = (page, enabled) => page.send('Emulation.setFocusEmulationEnabled', { enabled });
const none = async () => {};
const front = (page) => page.send('Page.bringToFront');
const painted = (page) =>
  page.until(
    () => performance.getEntriesByType('paint').length > 0 && document.activeElement?.id === 'field'
  );
const commit = ['--allow-pre-commit-input'];
const variants = {
  off: { focused: false },
  default: { focused: true },
  commit: { focused: false, args: commit },
  both: { focused: true, args: commit },
  painted: { focused: false, before: painted },
};

const clear = () => {
  const field = document.querySelector('#field');
  field.value = '';
  field.blur();
  field.focus();
};

async function typed(page, variant, text) {
  await page.evaluate(clear);
  await (variant.before ?? none)(page);
  await (variant.input ?? ((p, t) => p.type(t)))(page, text);
  await sleep(300);
  return page.evaluate(state);
}

async function one(name, wave, index) {
  const variant = variants[name];
  const hooks = [];
  const t = {
    name: `${name}-${wave}-${index}`,
    filePath: 'focus-probe.test.mjs',
    after: (fn) => hooks.push(fn),
  };
  const chrome = await launch({
    roots: [['/', 'test/integration/page/']],
    isolated: true,
    focused: variant.focused,
    args: variant.args ?? [],
    coverage: [],
  });
  const row = { name, wave, index, shard };
  try {
    const page = await chrome.page(t);
    await (variant.open ?? none)(page);
    await page.goto('/');
    await page.evaluate(track);
    row.loaded = await page.evaluate(state);
    row.first = await typed(page, variant, 'abc');
    if (row.first.value !== 'abc') {
      await sleep(2000);
      row.retry = await typed(page, variant, 'abc');
    }
    await (variant.after ?? none)(page);
    row.again = await typed(page, variant, 'xyz');
    const second = await page.tab();
    await (variant.open ?? none)(second);
    await second.goto('/');
    await second.evaluate(track);
    row.second = await typed(second, variant, 'abc');
    await front(second);
    await sleep(500);
    row.back = await page.evaluate(state);
  } catch (error) {
    row.error = error.message.split('\n')[0];
  } finally {
    for (const hook of hooks) await hook().catch(() => undefined);
    await chrome.close();
  }
  const ok = (s) => s?.value === 'abc' || s?.value === 'xyz';
  console.log(
    `PROBE ${name} wave=${wave} shard=${shard} first=${ok(row.first)} retry=${row.retry ? ok(row.retry) : '-'} again=${ok(row.again)} second=${ok(row.second)} back=${row.back?.vis}/${row.back?.focus} ${JSON.stringify(row)}`
  );
}

const names = Object.keys(variants);
for (let wave = 0; wave < 2; wave++) {
  await Promise.all(names.flatMap((name) => [0, 1, 2].map((index) => one(name, wave, index))));
}

async function warm(name, args) {
  const hooks = [];
  const t = {
    name: `warm-${name}`,
    filePath: 'focus-probe.test.mjs',
    after: (fn) => hooks.push(fn),
  };
  const chrome = await launch({
    roots: [['/', 'test/integration/page/']],
    isolated: true,
    focused: false,
    args,
    coverage: [],
  });
  const tally = { same: 0, fresh: 0, runs: 0 };
  try {
    const page = await chrome.page(t);
    await page.goto('/');
    for (let i = 0; i < 10; i++) {
      await page.goto(i % 2 ? '/' : '/plain.html');
      await page.goto('/');
      await page.evaluate(clear);
      await page.type('abc');
      await sleep(300);
      if ((await page.evaluate(state)).value === 'abc') tally.same += 1;
      const other = await page.tab();
      await other.goto('/');
      await other.evaluate(clear);
      await other.type('abc');
      await sleep(300);
      if ((await other.evaluate(state)).value === 'abc') tally.fresh += 1;
      await other.close();
      tally.runs += 1;
    }
  } catch (error) {
    tally.error = error.message.split('\n')[0];
  } finally {
    for (const hook of hooks) await hook().catch(() => undefined);
    await chrome.close();
  }
  console.log(`PROBE-WARM ${name} shard=${shard} ${JSON.stringify(tally)}`);
}

await Promise.all([warm('off', []), warm('commit', commit)]);
