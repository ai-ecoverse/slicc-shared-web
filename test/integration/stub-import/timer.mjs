import { start } from 'no-such-package';

start();
setInterval(() => {}, 1000);
globalThis.timerStarted = true;
await new Promise(() => {});
