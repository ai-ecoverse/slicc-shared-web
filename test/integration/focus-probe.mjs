import { test } from 'node:test';
import { launch } from '@ai-ecoverse/slicc-shared-web/harness';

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
  const field = document.querySelector('#field');
  field.addEventListener('focus', () => window.events.push('field:focus'));
  field.addEventListener('blur', () => window.events.push('field:blur'));
};

const none = async () => {};
const front = (page) => page.send('Page.bringToFront');
const variants = {
  off: { focused: false, open: none, before: none },
  default: { focused: true, open: none, before: none },
  front: { focused: false, open: none, before: front },
  open: { focused: false, open: front, before: none },
  around: { focused: false, open: none, before: none, around: true },
};

async function typeInto(page, variant) {
  if (variant.around) await page.send('Emulation.setFocusEmulationEnabled', { enabled: true });
  await page.type('abc');
  if (variant.around) await page.send('Emulation.setFocusEmulationEnabled', { enabled: false });
}

export function probe(name, index) {
  const variant = variants[name];
  test(`probe ${name} ${index}`, async (t) => {
    const chrome = await launch({
      roots: [['/', 'test/integration/page/']],
      isolated: true,
      focused: variant.focused,
    });
    const page = await chrome.page(t);
    t.after(() => chrome.close());
    await variant.open(page);
    await page.goto('/');
    await page.evaluate(track);
    const loaded = await page.evaluate(state);
    await variant.before(page);
    await page.evaluate(() => {
      document.querySelector('#field').blur();
      document.querySelector('#field').focus();
    });
    await typeInto(page, variant);
    await new Promise((resolve) => setTimeout(resolve, 300));
    const post = await page.evaluate(state);
    const second = await page.tab();
    await variant.open(second);
    await second.goto('/');
    await second.evaluate(track);
    await variant.before(second);
    await second.evaluate(() => document.querySelector('#field').focus());
    await typeInto(second, variant);
    await new Promise((resolve) => setTimeout(resolve, 300));
    const later = await second.evaluate(state);
    const back = await page.evaluate(state);
    const typed = post.value === 'abc';
    console.log(
      `PROBE ${name} ${index} typed=${typed} second=${later.value === 'abc'} ${JSON.stringify({ loaded, post, later, back })}`
    );
  });
}
