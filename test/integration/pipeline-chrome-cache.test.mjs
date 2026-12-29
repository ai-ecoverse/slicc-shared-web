import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { evaluate, job, steps } from './pipeline-steps.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));
const text = readFileSync(join(root, '.github/workflows/pipeline.yml'), 'utf8');
const jobNames = [...text.slice(text.indexOf('\njobs:\n')).matchAll(/^ {2}([a-z][\w-]*):$/gm)].map(
  (match) => match[1]
);
const dirs = [];
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const scratch = () => {
  const dir = mkdtempSync(join(tmpdir(), 'slicc-chrome-cache-'));
  dirs.push(dir);
  return dir;
};

const named = (list, id) => {
  const found = list.find((step) => step.id === id);
  assert.ok(found, `no ${id} step`);
  return found;
};

const header = (name) => job(name).split('\n    steps:')[0];
const pinned = /^actions\/cache\/(restore|save)@[0-9a-f]{40}$/;
const stable = '159.0.8154.59';

function run(script, env, options = {}) {
  const dir = scratch();
  const output = join(dir, 'output');
  writeFileSync(output, '');
  const result = spawnSync('bash', ['-e', '-c', script], {
    encoding: 'utf8',
    cwd: options.cwd ?? dir,
    env: { PATH: process.env.PATH, HOME: dir, GITHUB_OUTPUT: output, ...env },
  });
  const outputs = {};
  for (const line of readFileSync(output, 'utf8').split('\n').filter(Boolean)) {
    const at = line.indexOf('=');
    outputs[line.slice(0, at)] = line.slice(at + 1);
  }
  return { ...result, outputs };
}

function feed() {
  const dir = scratch();
  const mock = join(dir, 'mock.mjs');
  const calls = join(dir, 'calls');
  writeFileSync(
    mock,
    `import { appendFileSync } from 'node:fs';
globalThis.fetch = async (url) => {
  appendFileSync(process.env.CALLS, url + '\\n');
  if (process.env.FEED_STATUS) return new Response('', { status: Number(process.env.FEED_STATUS) });
  if (url.endsWith('/last-known-good-versions-with-downloads.json'))
    return Response.json({ channels: { Stable: { version: process.env.STABLE }, Beta: { version: '160.0.8200.1' } } });
  if (url.endsWith('/latest-versions-per-milestone-with-downloads.json'))
    return Response.json({ milestones: { 158: { version: '158.0.8100.12' } } });
  return new Response('', { status: 404 });
};
`
  );
  return { mock, calls };
}

function resolve(chrome, extra = {}) {
  const { mock, calls } = feed();
  const step = named(steps('plan'), 'chrome');
  const result = run(step.run, {
    CHROME: chrome,
    CALLS: calls,
    STABLE: stable,
    NODE_OPTIONS: `--import=${mock}`,
    ...extra,
  });
  let requests = [];
  try {
    requests = readFileSync(calls, 'utf8').split('\n').filter(Boolean);
  } catch {}
  return { ...result, requests };
}

test('plan resolves the chrome input to a full Chrome for Testing version with the one small request slicc-cdp makes, and never downloads a zip', () => {
  const plan = steps('plan');
  const step = named(plan, 'chrome');
  assert.equal(
    step.if,
    "github.event_name != 'push' && (inputs.test != '' || inputs.review-browsers)"
  );
  assert.equal(step.env.CHROME, '${{ inputs.chrome }}');
  assert.match(job('plan'), /\n {6}chrome: \$\{\{ steps\.chrome\.outputs\.version \}\}\n/);
  assert.ok(
    plan.indexOf(step) > plan.findIndex((other) => other.uses?.startsWith('actions/setup-node@'))
  );

  const unpinned = resolve('');
  assert.equal(unpinned.status, 0, unpinned.stderr);
  assert.equal(unpinned.outputs.version, stable);
  assert.deepEqual(unpinned.requests, [
    'https://googlechromelabs.github.io/chrome-for-testing/last-known-good-versions-with-downloads.json',
  ]);

  const exact = resolve('148.0.7778.97');
  assert.equal(exact.outputs.version, '148.0.7778.97');
  assert.deepEqual(exact.requests, []);

  const milestone = resolve('158');
  assert.equal(milestone.outputs.version, '158.0.8100.12');
  assert.deepEqual(milestone.requests, [
    'https://googlechromelabs.github.io/chrome-for-testing/latest-versions-per-milestone-with-downloads.json',
  ]);

  for (const [chrome, extra] of [
    ['', { FEED_STATUS: '429' }],
    ['', { STABLE: 'stable' }],
    ['', { STABLE: '' }],
    ['157', {}],
    ['stable', {}],
    ['159.0.8154.59; rm -rf ~', {}],
  ]) {
    const unknown = resolve(chrome, extra);
    assert.equal(unknown.status, 0, unknown.stderr);
    assert.equal(unknown.outputs.version, '', `${chrome} ${JSON.stringify(extra)}`);
    assert.match(unknown.stdout, /::warning title=Chrome::.*not cached/);
  }
  for (const result of [unpinned, exact, milestone])
    assert.ok(result.requests.every((url) => !url.endsWith('.zip')));
});

test('every job that runs install-browser restores the browser first, keyed by the resolved version, the OS and the architecture, with no restore-keys', () => {
  const installers = jobNames.filter((name) =>
    steps(name).some((step) => step.run?.includes('install-browser'))
  );
  assert.deepEqual(installers, ['test', 'reviewer', 'downloads']);
  const scripts = new Set();
  for (const name of installers) {
    const list = steps(name);
    const install = list.findIndex((step) => step.run?.includes('install-browser'));
    const key = list.findIndex((step) => step.id === 'browser');
    const restore = list.findIndex((step) => step.id === 'browser-cache');
    assert.ok(
      key >= 0 && key < restore && restore < install,
      `${name}: ${key} ${restore} ${install}`
    );
    const keyStep = list[key];
    const version =
      name === 'downloads'
        ? '${{ steps.chrome.outputs.version }}'
        : '${{ needs.plan.outputs.chrome }}';
    assert.equal(keyStep.env.VERSION, version, name);
    const used = { test: " && inputs.test != ''", reviewer: ' && inputs.review-browsers' };
    assert.equal(keyStep.if, `${version.slice(4, -3)} != ''${used[name] ?? ''}`, name);
    scripts.add(keyStep.run);
    const cache = list[restore];
    assert.match(cache.uses, pinned, name);
    assert.ok(cache.uses.startsWith('actions/cache/restore@'), name);
    assert.equal(cache.if, "steps.browser.outputs.key != ''", name);
    assert.equal(cache.with.path, '${{ steps.browser.outputs.path }}', name);
    assert.equal(cache.with.key, '${{ steps.browser.outputs.key }}', name);
    assert.equal(cache.with['restore-keys'], undefined, name);
    assert.doesNotMatch(cache.raw, /restore-keys/, name);
    if (name !== 'downloads') assert.match(header(name), /\n {4}needs: \[plan[,\]]/, name);
  }
  assert.equal(scripts.size, 1);
  assert.doesNotMatch(text, /slicc-cdp-chrome-[^\n]*restore-keys|restore-keys: slicc-cdp/);
});

test('the key names the OS, the architecture and the full version, and the path is the directory slicc-cdp installs that version to', () => {
  const script = named(steps('test'), 'browser').run;
  const home = scratch();
  const linux = run(script, {
    VERSION: stable,
    RUNNER_OS: 'Linux',
    RUNNER_ARCH: 'X64',
    HOME: home,
  });
  assert.equal(linux.status, 0, linux.stderr);
  assert.deepEqual(linux.outputs, {
    root: `${home}/.cache/slicc-cdp/browsers`,
    path: `${home}/.cache/slicc-cdp/browsers/chrome-${stable}-*`,
    key: `slicc-cdp-chrome-Linux-X64-${stable}`,
  });
  const arm = run(script, {
    VERSION: stable,
    RUNNER_OS: 'Linux',
    RUNNER_ARCH: 'ARM64',
    HOME: home,
    XDG_CACHE_HOME: '/xdg',
  });
  assert.equal(arm.outputs.path, `/xdg/slicc-cdp/browsers/chrome-${stable}-*`);
  assert.equal(arm.outputs.key, `slicc-cdp-chrome-Linux-ARM64-${stable}`);
  const mac = run(script, {
    VERSION: stable,
    RUNNER_OS: 'macOS',
    RUNNER_ARCH: 'ARM64',
    HOME: home,
  });
  assert.equal(mac.outputs.root, `${home}/Library/Caches/slicc-cdp/browsers`);
  assert.equal(mac.outputs.key, `slicc-cdp-chrome-macOS-ARM64-${stable}`);
  const own = run(script, {
    VERSION: stable,
    RUNNER_OS: 'Linux',
    RUNNER_ARCH: 'X64',
    HOME: home,
    SLICC_BROWSERS_PATH: '/browsers',
  });
  assert.equal(own.outputs.root, '/browsers');
  for (const VERSION of ['', 'stable', '159', '159.0.8154.59/x', '1.2.3.4 5']) {
    const none = run(script, { VERSION, RUNNER_OS: 'Linux', RUNNER_ARCH: 'X64', HOME: home });
    assert.equal(none.status, 0, none.stderr);
    assert.deepEqual(none.outputs, {}, VERSION);
  }
  const windows = run(script, {
    VERSION: stable,
    RUNNER_OS: 'Windows',
    RUNNER_ARCH: 'X64',
    HOME: home,
  });
  assert.deepEqual(windows.outputs, {});
});

test('only a push to main saves the browser, once per version, and pull requests and the merge queue only restore it', () => {
  const saves = jobNames.flatMap((name) =>
    steps(name)
      .filter((step) => /^actions\/cache(\/save)?@/.test(step.uses ?? ''))
      .map((step) => ({ name, step }))
  );
  assert.deepEqual(
    saves.map(({ name, step }) => `${name} ${step.with.path}`),
    [
      'downloads node_modules/.cache/slicc-harness/cdn',
      'downloads ${{ steps.browser.outputs.path }}',
    ]
  );
  assert.match(
    header('downloads'),
    /\n {4}if: github\.event_name == 'push' && github\.ref == 'refs\/heads\/main'\n/
  );
  const list = steps('downloads');
  const resolveStep = named(list, 'chrome');
  assert.equal(resolveStep.run, named(steps('plan'), 'chrome').run);
  assert.equal(resolveStep.if, "inputs.test != '' || inputs.review-browsers");
  assert.equal(resolveStep.env.CHROME, '${{ inputs.chrome }}');
  const lookup = named(list, 'browser-cache');
  assert.equal(lookup.with['lookup-only'], 'true');
  const install = named(list, 'browser-install');
  assert.ok(install.continueOnError);
  assert.equal(
    install.if,
    "steps.browser.outputs.key != '' && steps.browser-cache.outputs.cache-hit != 'true'"
  );
  const save = list.find(
    (step) =>
      step.uses?.startsWith('actions/cache/save@') &&
      step.with.path === '${{ steps.browser.outputs.path }}'
  );
  assert.match(save.uses, pinned);
  assert.equal(save.if, "steps.browser-install.outputs.ready == 'true'");
  assert.equal(save.with.key, '${{ steps.browser.outputs.key }}');
  assert.ok(list.indexOf(save) > list.indexOf(install));
  assert.ok(list.indexOf(install) > list.findIndex((step) => step.id === 'fill'));
  for (const [hit, ran] of [
    ['true', false],
    ['false', true],
    ['', true],
  ])
    assert.equal(
      evaluate(install.if, {
        steps: {
          browser: { outputs: { key: 'k' } },
          'browser-cache': { outputs: { 'cache-hit': hit } },
        },
      }),
      ran
    );
});

function fakeNpx(dir, installs) {
  const bin = join(dir, 'bin');
  mkdirSync(bin, { recursive: true });
  const log = join(dir, 'npx.log');
  writeFileSync(
    join(bin, 'npx'),
    `#!/bin/sh\necho "$*" >> "${log}"\nmkdir -p "$ROOT/chrome-${installs}-linux64"\necho '{}' > "$ROOT/chrome-${installs}-linux64/.slicc-cdp-browser.json"\n`
  );
  writeFileSync(join(bin, 'npm'), `#!/bin/sh\necho "npm $*" >> "${log}"\n`);
  writeFileSync(join(bin, 'sudo'), '#!/bin/sh\nexit 1\n');
  for (const file of ['npx', 'npm', 'sudo']) chmodSync(join(bin, file), 0o755);
  return { bin, log };
}

test('the push job installs the browser the way the shards do and saves it only when the installed version is the key', () => {
  const install = named(steps('downloads'), 'browser-install');
  for (const [installs, ready] of [
    [stable, 'true'],
    ['159.0.8154.60', undefined],
  ]) {
    const dir = scratch();
    const { bin, log } = fakeNpx(dir, installs);
    const rootDir = join(dir, 'browsers');
    const result = run(install.run, {
      PATH: `${bin}:${process.env.PATH}`,
      CHROME: '',
      VERSION: stable,
      ROOT: rootDir,
      INSTALL: 'npm ci',
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.outputs.ready, ready, installs);
    const calls = readFileSync(log, 'utf8');
    assert.match(calls, /^npm ci\n/);
    assert.match(calls, /^--yes --package @ai-ecoverse\/slicc-cdp slicc-cdp install-browser$/m);
    if (!ready) assert.match(result.stdout, /::warning title=Chrome::/);
  }
});
