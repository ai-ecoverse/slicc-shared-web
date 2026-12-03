import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { platform } from 'node:process';
import { after, test } from 'node:test';
import { bounded, sleep, TIMED_OUT } from '../../harness/util.mjs';

const base = await mkdtemp(join(tmpdir(), 'slicc-launch-failure-'));
after(() => rm(base, { recursive: true, force: true }));

const HUNG = 30000;
const harness = new URL('../../harness/index.mjs', import.meta.url).href;
const chromeModule = new URL('../../harness/chrome.mjs', import.meta.url).href;

const fakeChrome = `const { spawn } = require('node:child_process');
const fs = require('node:fs');
const helper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 120000)'], { stdio: 'ignore' });
fs.writeFileSync(
  process.env.FAKE_CHROME_REPORT,
  JSON.stringify({ pid: process.pid, helper: helper.pid, display: process.env.DISPLAY ?? null })
);
setTimeout(() => process.exit(3), 120000);
const mode = process.env.FAKE_CHROME_MODE;
if (mode === 'chatty') setInterval(() => process.stderr.write('still starting\\n'), 100);
if (mode === 'cdp') {
  process.stderr.write('DevTools listening on ws://127.0.0.1:9/devtools/browser/fake\\n');
  const out = fs.createWriteStream(null, { fd: 4 });
  let partial = '';
  fs.createReadStream(null, { fd: 3, encoding: 'utf8' }).on('data', (chunk) => {
    const parts = (partial + chunk).split('\\0');
    partial = parts.pop();
    for (const part of parts) {
      const { id, method } = JSON.parse(part);
      const failing = method === 'Target.setDiscoverTargets';
      const answer = failing
        ? { id, error: { code: -32000, message: 'injected failure' } }
        : { id, result: {} };
      out.write(JSON.stringify(answer) + '\\0');
      if (method === 'Browser.close') setTimeout(() => process.exit(0), 50);
    }
  });
}
`;

const executable = join(base, 'chrome');
await writeFile(executable, `#!${process.execPath}\n${fakeChrome}`);
await chmod(executable, 0o755);

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code !== 'ESRCH';
  }
}

async function marked(marker) {
  if (platform !== 'linux') return [];
  const pids = (await readdir('/proc')).filter((name) => /^\d+$/.test(name));
  const found = await Promise.all(
    pids.map(async (pid) => {
      const environ = await readFile(`/proc/${pid}/environ`, 'utf8').catch(() => '');
      const stat = await readFile(`/proc/${pid}/stat`, 'utf8').catch(() => '');
      const zombie = / Z /.test(stat.slice(stat.lastIndexOf(')')));
      return environ.split('\0').includes(`FAKE_CHROME_RUN=${marker}`) && !zombie
        ? [Number(pid)]
        : [];
    })
  );
  return found.flat().filter((pid) => pid !== process.pid);
}

async function running(report, marker) {
  const known = report ? [report.pid, report.helper] : [];
  const all = new Set([...known, ...(await marked(marker))]);
  return [...all].filter(alive);
}

async function settled(report, marker, ms = 10000) {
  for (const deadline = Date.now() + ms; Date.now() < deadline; await sleep(100)) {
    if ((await running(report, marker)).length === 0) return [];
  }
  return running(report, marker);
}

function scenario(options, startup) {
  const tuned = startup
    ? `const chrome = await import(${JSON.stringify(chromeModule)});
      Object.assign(chrome.STARTUP, ${JSON.stringify(startup)});`
    : '';
  return `${tuned}
    const { launch } = await import(${JSON.stringify(harness)});
    const options = ${JSON.stringify(options)};
    await launch({ roots: [['/', 'test/integration/page/']], coverage: [], ...options }).then(
      async (chrome) => {
        console.log(JSON.stringify({ launched: true }));
        await chrome.close();
      },
      (error) => console.log(JSON.stringify({ error: error.message }))
    );`;
}

async function fail(mode, options = {}, startup = undefined) {
  const dir = await mkdtemp(join(base, `${mode}-`));
  const temp = join(dir, 'tmp');
  await mkdir(temp);
  const reported = join(dir, 'report.json');
  const marker = randomUUID();
  const env = {
    ...process.env,
    TMPDIR: temp,
    FAKE_CHROME_MODE: mode,
    FAKE_CHROME_REPORT: reported,
    FAKE_CHROME_RUN: marker,
  };
  delete env.NODE_TEST_CONTEXT;
  const child = spawn(
    process.execPath,
    ['--input-type=module', '-e', scenario({ executable, ...options }, startup)],
    { env, stdio: ['ignore', 'pipe', 'pipe'] }
  );
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => {
    stdout += chunk;
  });
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
  });
  const exited = new Promise((resolve) => child.once('exit', () => resolve(true)));
  const hung = (await bounded(exited, 'the launching process', HUNG)) === TIMED_OUT;
  const report = JSON.parse(await readFile(reported, 'utf8').catch(() => 'null'));
  const left = hung ? await running(report, marker) : await settled(report, marker);
  for (const pid of [child.pid, ...left]) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {}
  }
  const line = stdout.trim().split('\n').at(-1) ?? '';
  const result = line.startsWith('{') ? JSON.parse(line) : {};
  return { hung, left, report, result, stderr, files: await readdir(temp) };
}

function clean({ hung, left, files, stderr }) {
  assert.equal(hung, false, `the launching process still ran after ${HUNG} ms\n${stderr}`);
  assert.deepEqual(left, [], 'processes the launch started still run');
  assert.deepEqual(files, [], 'the launch left directories behind');
}

test('a launch whose CDP setup fails stops Chrome, its helpers and its display', {
  timeout: 90000,
}, async () => {
  const outcome = await fail('cdp');
  assert.match(outcome.result.error ?? '', /Target\.setDiscoverTargets: injected failure/);
  assert.ok(outcome.report, 'the fake browser started');
  clean(outcome);
});

test('a browser that never prints DevTools listening and goes quiet fails the launch', {
  timeout: 90000,
}, async () => {
  const outcome = await fail('silent', {}, { quiet: 1000, limit: 20000 });
  assert.match(
    outcome.result.error ?? '',
    /no "DevTools listening on" line .*nothing for 1 s.*\n.*printed nothing/s
  );
  clean(outcome);
});

test('a browser that keeps printing but never DevTools listening fails at the limit', {
  timeout: 90000,
}, async () => {
  const outcome = await fail('chatty', {}, { quiet: 1000, limit: 3000 });
  assert.match(outcome.result.error ?? '', /no "DevTools listening on" line in 3 s/);
  assert.match(outcome.result.error ?? '', /still starting/);
  clean(outcome);
});

test('a launch with an unreadable extension leaves no server running', {
  timeout: 90000,
}, async () => {
  const missing = join(base, 'no-manifest');
  await mkdir(missing);
  const outcome = await fail('cdp', { extensions: [missing] });
  assert.match(outcome.result.error ?? '', /manifest\.json/);
  clean(outcome);
});
