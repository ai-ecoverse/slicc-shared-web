import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after } from 'node:test';
import { isDeepStrictEqual } from 'node:util';

export const linux = process.platform === 'linux';
export const root0 = process.getuid?.() === 0;
const dirs = [];
after(() => {
  for (const dir of dirs) {
    try {
      chmodSync(dir, 0o700);
    } catch {}
    rmSync(dir, { recursive: true, force: true });
  }
});

export function scratch(prefix = 'pipeline-test-secrets-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

export const which = (name, path = process.env.PATH) =>
  spawnSync('/bin/sh', ['-c', `command -v ${name}`], {
    env: { PATH: path },
    encoding: 'utf8',
  }).stdout.trim();
const binBash = spawnSync('/bin/bash', ['-c', 'echo "${BASH_VERSINFO[0]}"'], { encoding: 'utf8' });
export const stepBash = Number(binBash.stdout) >= 4 ? '/bin/bash' : which('bash');
export const realSleep = which('sleep');

export const family = (prefix) => Array.from({ length: 8 }, (_, at) => `${prefix}${at + 1}`);

export const mark = (name) => `${name.toLowerCase()}-${randomBytes(8).toString('hex')}`;
export const long = `L${'A'.repeat(99)}`;
export const values = {
  DECLARED: mark('declared'),
  SECOND: mark('second'),
  THIRD: mark('third'),
  MULTI: `${mark('multi')}\n${mark('line')}`,
  EQUALS: `a=b=${mark('equals')}`,
  SPACED: ` ${mark('spaced')} \t`,
  HEREDOC: `${mark('heredoc')}\nEOF\nPATH=/nowhere\nSLICC_EOF\n<<EOF\n'"$(id)\`id\`\\`,
  [long]: mark('long'),
};
export const pieces = (list) =>
  list
    .filter(Boolean)
    .flatMap((value) => [value, ...value.split('\n')])
    .filter((value) => value.trim().length > 6);

const dumpSource = `import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
const [out, stop] = process.argv.slice(2);
const linux = process.platform === 'linux';
const parent = (pid) =>
  linux
    ? Number(readFileSync('/proc/' + pid + '/stat', 'utf8').replace(/^[\\s\\S]*\\) /, '').split(' ')[1])
    : Number(execFileSync('/bin/ps', ['-o', 'ppid=', '-p', String(pid)], { encoding: 'utf8' }).trim());
const environ = (pid) =>
  linux
    ? readFileSync('/proc/' + pid + '/environ', 'latin1')
    : execFileSync('/bin/ps', ['-wwE', '-o', 'command=', '-p', String(pid)], { encoding: 'latin1' });
const hex = (text, encoding) => Buffer.from(text, encoding).toString('hex');
const chain = [];
for (let pid = process.pid; pid > 1 && pid !== Number(stop) && chain.length < 20; pid = parent(pid)) {
  chain.push({ pid, environ: hex(environ(pid), 'latin1') });
}
const env = Object.fromEntries(Object.entries(process.env).map(([key, value]) => [key, hex(value, 'utf8')]));
writeFileSync(out, JSON.stringify({ env, chain }));
`;
const dumper = join(scratch(), 'dump.mjs');
writeFileSync(dumper, dumpSource);

export const quote = (value) => `'${value.replace(/'/g, "'\\''")}'`;
export const dump = (out, code = 0) =>
  `${quote(process.execPath)} ${quote(dumper)} ${quote(out)} ${process.pid}; exit ${code}`;

export function wide(text) {
  const le16 = Buffer.from(text, 'utf16le');
  const be16 = Buffer.from(le16).swap16();
  const le32 = Buffer.alloc(text.length * 4);
  for (let at = 0; at < text.length; at += 1) le32.writeUInt32LE(text.charCodeAt(at), at * 4);
  const be32 = Buffer.from(le32).swap32();
  return [
    ['UTF-16LE', Buffer.concat([Buffer.from([0xff, 0xfe]), le16])],
    ['UTF-16BE', Buffer.concat([Buffer.from([0xfe, 0xff]), be16])],
    ['UTF-32LE', Buffer.concat([Buffer.from([0xff, 0xfe, 0, 0]), le32])],
    ['UTF-32BE', Buffer.concat([Buffer.from([0, 0, 0xfe, 0xff]), be32])],
  ];
}

export const runnerFiles = ['GITHUB_ENV', 'GITHUB_OUTPUT', 'GITHUB_STEP_SUMMARY', 'GITHUB_PATH'];

export function prepare(path, state) {
  if (state.kind === 'absent' || state.kind === 'unset') return;
  if (state.kind === 'directory') {
    mkdirSync(path);
    return;
  }
  writeFileSync(path, state.bytes ?? '');
  if (state.mode !== undefined) chmodSync(path, state.mode);
}

export function snapshot(path) {
  try {
    const stat = lstatSync(path);
    if (stat.isDirectory()) return { directory: readdirSync(path) };
    chmodSync(path, 0o600);
    const bytes = readFileSync(path);
    return { bytes: bytes.toString('hex'), mode: stat.mode & 0o777 };
  } catch {
    return { absent: true };
  }
}

export function before(state) {
  const dir = scratch();
  const path = join(dir, 'probe');
  prepare(path, state);
  return snapshot(path);
}

export const states = [
  ['absent', { kind: 'absent' }],
  ['unset', { kind: 'unset' }],
  ['empty', { kind: 'file', bytes: '' }],
  ['with content', { kind: 'file', bytes: 'EARLY=1\n' }],
  ['partly written', { kind: 'file', bytes: 'EARLY=1\nOTHER<<D\nhalf' }],
  ['UTF-8 byte order mark', { kind: 'file', bytes: '\uFEFFEARLY=1\n' }],
  ...wide('EARLY=1\n').map(([name, bytes]) => [name, { kind: 'file', bytes }]),
  ['a directory', { kind: 'directory' }],
  ['read-only, so a write fails', { kind: 'file', bytes: 'EARLY=1\n', mode: 0o400 }],
  ['write-only, so a read fails', { kind: 'file', bytes: 'EARLY=1\n', mode: 0o200 }],
  ['unreadable and unwritable', { kind: 'file', bytes: 'EARLY=1\n', mode: 0o000 }],
];

export function readDump(path) {
  if (!existsSync(path)) return undefined;
  const raw = JSON.parse(readFileSync(path, 'utf8'));
  return {
    env: Object.fromEntries(
      Object.entries(raw.env).map(([key, value]) => [
        key,
        Buffer.from(value, 'hex').toString('utf8'),
      ])
    ),
    chain: raw.chain.map(({ pid, environ }) => ({
      pid,
      environ: Buffer.from(environ, 'hex').toString('latin1'),
    })),
  };
}

export function files(dir) {
  const found = [];
  const walk = (at) => {
    for (const name of readdirSync(at)) {
      const path = join(at, name);
      let stat;
      try {
        stat = lstatSync(path);
      } catch {
        continue;
      }
      if (stat.isDirectory()) {
        try {
          walk(path);
        } catch {}
      } else if (stat.isFile()) {
        try {
          found.push({ path, text: readFileSync(path, 'latin1') });
        } catch {}
      }
    }
  };
  walk(dir);
  return found;
}

export function holders(needles) {
  const found = [];
  if (linux) {
    for (const name of readdirSync('/proc')) {
      if (!/^\d+$/.test(name)) continue;
      let text;
      try {
        text = readFileSync(`/proc/${name}/environ`, 'latin1');
      } catch {
        continue;
      }
      if (needles.some((needle) => text.includes(needle))) found.push(Number(name));
    }
    return found;
  }
  const listing = execFileSync('/bin/ps', ['-wwE', '-axo', 'pid=,command='], {
    encoding: 'latin1',
    maxBuffer: 1 << 28,
  });
  for (const line of listing.split('\n')) {
    if (needles.some((needle) => line.includes(needle)))
      found.push(Number(line.trim().split(' ')[0]));
  }
  return found.filter((pid) => pid !== process.pid);
}

export function noLeak(result, allowed, { slotPrefix, input }) {
  const all = pieces(result.given);
  const forbidden = pieces(result.given.filter((value) => !allowed.includes(value)));
  for (const value of all) {
    assert.ok(!result.stdout.includes(value), 'a slot value in the step stdout');
    assert.ok(!result.stderr.includes(value), 'a slot value in the step stderr');
  }
  const scanned = files(result.dir);
  assert.equal(
    scanned.some(({ path }) => path === result.out),
    existsSync(result.out),
    'the scan covers the environment dump'
  );
  for (const { path, text } of scanned) {
    for (const value of all) assert.ok(!text.includes(value), `a slot value in ${path}`);
  }
  const slotPattern = new RegExp(`(^|[\\0 ])${slotPrefix}\\d=`);
  for (const dump of result.dumps) {
    for (const [key, value] of Object.entries(dump.env)) {
      assert.ok(!key.startsWith('PIPELINE_'), key);
      assert.notEqual(key, input);
      for (const bad of forbidden) assert.ok(!value.includes(bad), `an undeclared value in ${key}`);
    }
    const shell = dump.chain.at(-1)?.environ;
    for (const { pid, environ } of dump.chain.slice(0, -1)) {
      if (environ === shell) continue;
      assert.doesNotMatch(environ, slotPattern, `a slot in the environment of ${pid}`);
      assert.ok(!environ.includes(`${input}=`), `the names in the environment of ${pid}`);
      for (const bad of forbidden)
        assert.ok(!environ.includes(bad), `an undeclared value in ${pid}`);
    }
  }
}

export function canaries({ dir, fakeBin, slots, declared, isCommand }) {
  const bin = join(dir, 'canary-bin');
  mkdirSync(bin);
  const log = join(dir, 'canary.log');
  writeFileSync(log, '');
  const slotTest = slots.map((slot) => `\${${slot}+x}`).join('');
  const declaredTest = declared.map((name) => `\${${name}+x}`).join('');
  const record = (label, command, argv = false) =>
    `s=0; d=0; c=0; [ -z "${slotTest}" ] || s=1; [ -z "${declaredTest}" ] || d=1; ${command} && c=1; printf '%s\\0' ${quote(label)} "$s" "$d" "$c" ${argv ? '"$#" "$@"' : '0'} >> ${quote(log)}`;
  const seen = new Set();
  const path = `${fakeBin}:${process.env.PATH}`;
  for (const folder of path.split(':')) {
    let names;
    try {
      names = readdirSync(folder);
    } catch {
      continue;
    }
    for (const name of names) {
      if (seen.has(name) || !/^[\w.[+-]+$/.test(name)) continue;
      const real = join(folder, name);
      try {
        if (!statSync(real).isFile()) continue;
        accessSync(real, constants.X_OK);
      } catch {
        continue;
      }
      seen.add(name);
      writeFileSync(
        join(bin, name),
        `#!/bin/bash -p\n${record(`exe:${name}`, 'false', true)}\nexec ${quote(real)} "$@"\n`,
        { mode: 0o755 }
      );
    }
  }
  const bashEnv = join(dir, 'bash-env.sh');
  writeFileSync(bashEnv, `${record('bash-env', isCommand)}\n`);
  const functions = {};
  for (const name of ['unset', 'export', 'echo', 'set']) {
    functions[`BASH_FUNC_${name}%%`] =
      `() { ${record(`function:${name}`, isCommand).replace('printf', 'builtin printf')}; builtin ${name} "$@"; }`;
  }
  const modules = join(dir, 'node-path');
  mkdirSync(modules);
  for (const name of ['fs', 'path', 'child_process', 'os', 'util'])
    writeFileSync(
      join(modules, `${name}.js`),
      `require('node:fs').appendFileSync(${JSON.stringify(log)}, ${JSON.stringify([`node-path:${name}`, '1', '1', '0', '0', ''].join('\0'))});\n`
    );
  return {
    bin,
    count: seen.size,
    env: { BASH_ENV: bashEnv, ENV: bashEnv, NODE_PATH: modules, ...functions },
    records: () => {
      const fields = readFileSync(log, 'utf8').split('\0');
      const found = [];
      for (let at = 0; at + 5 <= fields.length; ) {
        const [label, slot, declaredHere, command, count] = fields.slice(at, at + 5);
        const args = fields.slice(at + 5, at + 5 + Number(count));
        found.push({
          label,
          slot: slot === '1',
          declared: declaredHere === '1',
          command: command === '1',
          args,
        });
        at += 5 + Number(count);
      }
      return found;
    },
  };
}

export const launches = (entry, accepted) =>
  entry.label.startsWith('exe:') &&
  accepted.some((argv) => isDeepStrictEqual([entry.label.slice(4), ...entry.args], argv));

export function violations(records, accepted) {
  const found = [];
  for (const entry of records) {
    const exe = entry.label.startsWith('exe:');
    const command = exe ? launches(entry, accepted) : entry.command;
    if (entry.slot) found.push(`${entry.label} ran with a slot in its environment`);
    if (entry.declared && !command)
      found.push(`${entry.label} held a declared value and is not an accepted launcher`);
    if (!exe && !command) found.push(`${entry.label} ran in the step`);
  }
  return found;
}

export const shellOf = (step) =>
  step.lines.map((line) => /^ {8}shell: (.+)$/.exec(line)?.[1]).find(Boolean);

export const blockStart = 'slicc_upper=ABCDEFGHIJKLMNOPQRSTUVWXYZ\n';
export const blockEndLine = /\nunset -v slicc_upper [^\n]*\n/;
export const exportBlock =
  'for slicc_at in "${!slicc_names[@]}"; do\n  if [ -n "${slicc_values[slicc_at]}" ]; then export "${slicc_names[slicc_at]}=${slicc_values[slicc_at]}"; fi\ndone\nunset -v slicc_at slicc_names slicc_values\n';

export function sharedBlock(run) {
  const start = run.indexOf(blockStart);
  assert.ok(start >= 0, 'no name check');
  const end = blockEndLine.exec(run.slice(start));
  assert.ok(end, 'no end of the name check');
  return {
    header: run.slice(0, start),
    block: run.slice(start, start + end.index + end[0].length),
    rest: run.slice(start + end.index + end[0].length),
  };
}
