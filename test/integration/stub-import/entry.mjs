import widget, { make } from 'no-such-package/page';
import * as ui from 'no-such-package/ui';
import { decide } from './decide.mjs';
import { other, real } from './real.mjs';
import { side } from './throws.mjs';
import './effects.mjs';

const { surfaces, confirm } = ui;
if (decide(location)) throw new Error('decide was not overridden');
await widget.ready();
const made = make({ size: surfaces.length });
for (const item of surfaces) throw new Error(`iterated ${item}`);
globalThis.stubImportSeen = {
  ready: typeof widget.ready,
  made: typeof made,
  version: typeof ui.kernel.version,
  confirm: typeof confirm,
  real: real(2),
  other: other(),
  side: typeof side,
  dataset: typeof document.querySelector('x').dataset,
  text: `${make}`,
  number: Number(made) + 1,
  has: 'anything' in ui.kernel,
  built: typeof new widget.Thing(),
  set: Reflect.set(document, 'title', 'x'),
};
setInterval(() => {}, 1000);
export const value = 1;
