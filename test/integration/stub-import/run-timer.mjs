import { stubImport } from '../../../unit/stub-import.mjs';

await stubImport({
  entry: new URL('./timer.mjs', import.meta.url),
  load: () => import('./timer.mjs'),
  until: () => globalThis.timerStarted === true,
});
console.log('waited');
