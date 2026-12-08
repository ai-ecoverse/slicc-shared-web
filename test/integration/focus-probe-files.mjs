import { mkdirSync, writeFileSync } from 'node:fs';

const runs = Number(process.env.PROBE_RUNS ?? 10);
const dir = new URL('probe/', import.meta.url);
mkdirSync(dir, { recursive: true });
const names = ['off', 'default', 'front', 'open', 'around'];
for (let i = 0; i < runs; i++) {
  for (const name of names) {
    writeFileSync(
      new URL(`${name}-${i}.test.mjs`, dir),
      `import { probe } from '../focus-probe.mjs';\nprobe(${JSON.stringify(name)}, ${i});\n`
    );
  }
}
