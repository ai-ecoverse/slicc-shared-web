import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { argv } from 'node:process';

const [dir, runner] = argv.slice(2);
const rows = [];
for (const file of readdirSync(dir).filter((name) => name.endsWith('.json'))) {
  for (const record of JSON.parse(readFileSync(join(dir, file), 'utf8'))) rows.push(record);
}
const cell = (value) =>
  String(value ?? '')
    .replaceAll('|', '\\|')
    .replaceAll('\n', ' ')
    .slice(0, 220);
console.log(`### ${runner}\n`);
console.log(
  '| chrome | combo | webgl2 | webgl | renderer | pixel | webgl status | gl parts | blocklist lines | gpu process | error |'
);
console.log('|---|---|---|---|---|---|---|---|---|---|---|');
for (const record of rows) {
  const webgl2 = record.result?.webgl2;
  const webgl = record.result?.webgl;
  const blocked = (record.stderr ?? []).filter((line) =>
    /blocklist|kFatalFailure|GPU process|isn't usable|exited/i.test(line)
  );
  console.log(
    `| ${cell(record.version)} | ${cell(record.combo)} | ${cell(webgl2?.ok)} | ${cell(webgl?.ok)} | ${cell(webgl2?.renderer ?? webgl?.renderer)} | ${cell(webgl2?.pixel)} | ${cell(record.featureStatus?.webgl)} | ${cell(record.aux?.glImplementationParts)} | ${cell(blocked.map((line) => line.replace(/^\[[^\]]*\]\s*/, '')).join(' / '))} | ${cell(record.gpuProcess?.join(' ; '))} | ${cell(record.error?.split('\n')[0])} |`
  );
}
