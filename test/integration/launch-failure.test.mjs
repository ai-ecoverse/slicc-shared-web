import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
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
if (mode === 'cdp' || mode === 'stubborn') {
  process.stderr.write('DevTools listening on ws://127.0.0.1:9/devtools/browser/fake\\n');
  const profile = process.argv.find((arg) => arg.startsWith('--user-data-dir=')).slice(16);
  let partial = '';
  fs.createReadStream(null, { fd: 3, encoding: 'utf8' }).on('data', (chunk) => {
    const parts = (partial + chunk).split('\\0');
    partial = parts.pop();
    for (const part of parts) {
      const { id, method } = JSON.parse(part);
      const failing = mode === 'cdp' && method === 'Target.setDiscoverTargets';
      const result = method === 'Target.getTargets' ? { targetInfos: [] } : {};
      const answer = failing
        ? { id, error: { code: -32000, message: 'injected failure' } }
        : { id, result };
      fs.writeSync(4, JSON.stringify(answer) + '\\0');
      if (method !== 'Browser.close') continue;
      if (mode === 'cdp') setTimeout(() => process.exit(0), 50);
      else process.on('SIGUSR1', () => fs.mkdirSync(profile, { recursive: true }));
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

const launched = `console.log(JSON.stringify({ launched: true }));
  await chrome.close();`;

const outlived = `const { ChildProcess } = await import('node:child_process');
  Object.assign((await import(${JSON.stringify(chromeModule)})).WAITS, { exit: 500, kill: 500 });
  const { pid } = chrome;
  const signal = process.kill.bind(process);
  const kill = ChildProcess.prototype.kill;
  process.kill = (target, sent) => (Math.abs(target) === pid ? true : signal(target, sent));
  ChildProcess.prototype.kill = function (sent) {
    return this.pid === pid ? true : kill.call(this, sent);
  };
  let seen = 0;
  void chrome.exited.then(() => {
    seen += 1;
  });
  const closed = await chrome.close();
  const again = await chrome.close();
  const { existsSync } = await import('node:fs');
  signal(pid, 'SIGUSR1');
  while (!existsSync(chrome.profile)) await new Promise((resolve) => setTimeout(resolve, 10));
  signal(-pid, 'SIGKILL');
  const exit = await chrome.exited;
  await new Promise((resolve) => setTimeout(resolve, 100));
  const profile = chrome.profile;
  console.log(JSON.stringify({ closed, same: closed === again, exit, seen, pid, profile }));`;

function scenario(options, startup, body = launched) {
  const tuned = startup
    ? `const chrome = await import(${JSON.stringify(chromeModule)});
      Object.assign(chrome.STARTUP, ${JSON.stringify(startup)});`
    : '';
  return `${tuned}
    const { launch } = await import(${JSON.stringify(harness)});
    const options = ${JSON.stringify(options)};
    await launch({ roots: [['/', 'test/integration/page/']], coverage: [], ...options }).then(
      async (chrome) => {
        ${body}
      },
      (error) => console.log(JSON.stringify({ error: error.message }))
    );`;
}

async function fail(mode, options = {}, startup = undefined, body = undefined) {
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
    ['--input-type=module', '-e', scenario({ executable, ...options }, startup, body)],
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

test('close() of a browser that outlives its bounded waits reports the exit unconfirmed', {
  timeout: 90000,
}, async () => {
  const outcome = await fail('stubborn', { extension: false }, undefined, outlived);
  const { closed, same, exit, seen, pid, profile } = outcome.result;
  assert.ok(pid > 0, outcome.stderr);
  const dumps = closed.dirs[1] ?? '';
  assert.deepEqual(closed, {
    pid,
    exited: false,
    code: null,
    signal: null,
    dirs: [profile, dumps],
    display: null,
  });
  assert.equal(dirname(dumps), dirname(profile));
  assert.match(basename(dumps), /^slicc-crashes-/);
  assert.equal(same, true, 'a second close() gives the same result');
  assert.deepEqual(exit, { pid, code: null, signal: 'SIGKILL' });
  assert.equal(seen, 1);
  assert.match(outcome.stderr, new RegExp(`chrome: pid ${pid} still runs after SIGKILL`));
  assert.equal(outcome.hung, false, outcome.stderr);
  assert.deepEqual(outcome.left, [], 'processes the launch started still run');
  assert.deepEqual(outcome.files, [basename(profile)], 'the profile the browser made again');
});
