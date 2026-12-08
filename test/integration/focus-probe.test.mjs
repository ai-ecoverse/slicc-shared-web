import { test } from 'node:test';
import { launch } from '@ai-ecoverse/slicc-shared-web/harness';

const runs = Number(process.env.PROBE_RUNS ?? 8);

const state = () => ({
  focus: document.hasFocus(),
  vis: document.visibilityState,
  active: document.activeElement?.id ?? null,
  value: document.querySelector('#field')?.value ?? null,
  keys: window.keys ?? 0,
  events: window.events ?? [],
});

const track = () => {
  window.keys = 0;
  window.events = [];
  window.addEventListener(
    'keydown',
    () => {
      window.keys += 1;
    },
    true
  );
  for (const name of ['focus', 'blur'])
    window.addEventListener(name, () => window.events.push(name));
  document.addEventListener('visibilitychange', () =>
    window.events.push(`vis:${document.visibilityState}`)
  );
  document
    .querySelector('#field')
    .addEventListener('focus', () => window.events.push('field:focus'));
  document.querySelector('#field').addEventListener('blur', () => window.events.push('field:blur'));
};

const variants = {
  off: { focused: false, before: async () => {} },
  default: { focused: true, before: async () => {} },
  front: { focused: false, before: (page) => page.send('Page.bringToFront') },
  around: { focused: false, around: true, before: async () => {} },
  wait: { focused: false, before: () => new Promise((resolve) => setTimeout(resolve, 2000)) },
};

async function typeInto(page, variant) {
  if (variant.around) await page.send('Emulation.setFocusEmulationEnabled', { enabled: true });
  await page.type('abc');
  if (variant.around) await page.send('Emulation.setFocusEmulationEnabled', { enabled: false });
}

for (const [name, variant] of Object.entries(variants)) {
  test(`probe ${name}`, async (t) => {
    const results = [];
    for (let i = 0; i < runs; i++) {
      await t.test(`${name} ${i}`, async (st) => {
        const chrome = await launch({
          roots: [['/', 'test/integration/page/']],
          isolated: true,
          focused: variant.focused,
        });
        const page = await chrome.page(st);
        st.after(() => chrome.close());
        await page.goto('/');
        await page.evaluate(track);
        await variant.before(page);
        await page.evaluate(() => {
          document.querySelector('#field').blur();
          document.querySelector('#field').focus();
        });
        const pre = await page.evaluate(state);
        await typeInto(page, variant);
        await new Promise((resolve) => setTimeout(resolve, 300));
        const post = await page.evaluate(state);
        const second = await page.tab();
        await second.goto('/');
        await second.evaluate(track);
        await variant.before(second);
        await second.evaluate(() => document.querySelector('#field').focus());
        await typeInto(second, variant);
        await new Promise((resolve) => setTimeout(resolve, 300));
        const later = await second.evaluate(state);
        const back = await page.evaluate(state);
        const t0 = Date.now();
        const shot = await page.send('Page.captureScreenshot', { format: 'png' }, 8000).then(
          ({ data }) => `ok ${data.length} b ${Date.now() - t0} ms`,
          (error) => `fail ${error.message} ${Date.now() - t0} ms`
        );
        results.push({ i, pre, post, later, back, shot });
        console.log(`PROBE ${name} ${i} ${JSON.stringify({ pre, post, later, back, shot })}`);
      });
    }
    const typed = results.filter(({ post }) => post.value === 'abc').length;
    const later = results.filter(({ later: l }) => l.value === 'abc').length;
    console.log(
      `PROBE-SUMMARY ${name}: first page typed ${typed}/${results.length}, second page typed ${later}/${results.length}`
    );
  });
}
