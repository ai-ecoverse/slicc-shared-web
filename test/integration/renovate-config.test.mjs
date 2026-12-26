import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, matchesGlob } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const repo = fileURLToPath(new URL('../..', import.meta.url));
const resolver = fileURLToPath(new URL('renovate-config/resolve.mjs', import.meta.url));
const lookup = fileURLToPath(new URL('renovate-config/lookup.mjs', import.meta.url));
let dir;

before(async () => {
  const ci = await readFile(join(repo, '.github/workflows/ci.yml'), 'utf8');
  const pin = /^\s*RENOVATE=(\S+)$/m.exec(ci);
  assert.ok(pin, 'RENOVATE=<version> pin not found in .github/workflows/ci.yml');
  const [, version] = pin;
  dir = await mkdtemp(join(tmpdir(), 'slicc-renovate-'));
  await writeFile(join(dir, 'package.json'), '{"private":true}');
  await run(
    'npm',
    ['install', '--no-audit', '--no-fund', '--ignore-scripts', `renovate@${version}`],
    { cwd: dir, maxBuffer: 16 * 1024 * 1024 }
  );
});

after(() => dir && rm(dir, { recursive: true, force: true }));

async function resolve(configFile) {
  const { stdout } = await run(process.execPath, [resolver, dir, repo, configFile], {
    maxBuffer: 16 * 1024 * 1024,
  });
  return JSON.parse(stdout.trim().split('\n').at(-1));
}

async function looked(configFile, depName, cases) {
  const args = [lookup, dir, repo, configFile, depName, ...cases];
  const { stdout } = await run(process.execPath, args);
  return JSON.parse(stdout.trim().split('\n').at(-1));
}

async function offered(configFile, depName, cases) {
  const result = await looked(configFile, depName, cases);
  return Object.fromEntries(result.map((r) => [`${r.currentValue}:${r.newVersion}`, r.offered]));
}

async function automerged(configFile, depName, cases) {
  const result = await looked(configFile, depName, cases);
  return Object.fromEntries(
    result.map((r) => [
      `${r.currentValue}:${r.newVersion}`,
      r.offered && { automerge: r.automerge, platformAutomerge: r.platformAutomerge },
    ])
  );
}

test("this repo's own Renovate PRs automerge through GitHub auto-merge, like every repo on the preset", async () => {
  for (const upgrade of await resolve(join(repo, 'renovate.json'))) {
    assert.equal(upgrade.automerge, true, upgrade.depName);
    assert.equal(upgrade.automergeType, 'pr', upgrade.depName);
    assert.equal(upgrade.platformAutomerge, true, upgrade.depName);
    assert.equal(upgrade.usePlatformAutomerge, true, upgrade.depName);
  }
});

test('a repo that only extends the preset keeps GitHub auto-merge', async () => {
  const consumer = join(dir, 'consumer.json');
  await writeFile(consumer, JSON.stringify({ extends: ['github>ai-ecoverse/slicc-shared-web'] }));
  for (const upgrade of await resolve(consumer)) {
    assert.equal(upgrade.automerge, true, upgrade.depName);
    assert.equal(upgrade.usePlatformAutomerge, true, upgrade.depName);
  }
});

test('a repo that extends the preset is never offered @biomejs/biome 2.6.0 or 2.6.1, which have no platform packages', async () => {
  const consumer = join(dir, 'biome-consumer.json');
  await writeFile(consumer, JSON.stringify({ extends: ['github>ai-ecoverse/slicc-shared-web'] }));
  const cases = {
    '2.5.15:2.6.0': false,
    '2.5.15:2.6.1': false,
    '2.5.15:2.6.2': true,
    '2.5.15:2.6.3': true,
    '2.5.0:2.5.15': true,
    '2.5.14:2.5.15': true,
  };
  assert.deepEqual(await offered(consumer, '@biomejs/biome', Object.keys(cases)), cases);
});

test('semantic-release stays below 26.0.3: a repo that extends the preset is offered 26.0.2 but not 26.0.3 or later, and the plugin majors are still offered', async () => {
  const preset = JSON.parse(await readFile(join(repo, 'default.json'), 'utf8'));
  const matching = (name) =>
    preset.packageRules.filter((r) => r.matchPackageNames?.some((p) => matchesGlob(name, p)));
  const holds = matching('semantic-release').filter((r) => 'allowedVersions' in r);
  assert.equal(holds.length, 1);
  assert.equal(holds[0].allowedVersions, '<26.0.3');
  for (const phrase of [
    'EALLOWREMOTE',
    '@semantic-release/commit-analyzer',
    'Remove this rule once',
  ])
    assert.ok(holds[0].description.includes(phrase), phrase);
  assert.equal(
    matching('@semantic-release/npm').some((r) => 'allowedVersions' in r || r.enabled === false),
    false
  );
  const consumer = join(dir, 'semantic-release-consumer.json');
  await writeFile(consumer, JSON.stringify({ extends: ['github>ai-ecoverse/slicc-shared-web'] }));
  const held = {
    '25.0.9:26.0.2': true,
    '26.0.0:26.0.2': true,
    '26.0.2:26.0.3': false,
    '26.0.2:26.0.4': false,
    '26.0.2:26.1.0': false,
    '26.0.2:27.0.0': false,
    '25.0.9:25.0.10': true,
  };
  assert.deepEqual(await offered(consumer, 'semantic-release', Object.keys(held)), held);
  const cases = { '13.1.5:14.0.0': true, '13.1.5:13.2.0': true, '13.1.5:13.1.6': true };
  assert.deepEqual(await offered(consumer, '@semantic-release/npm', Object.keys(cases)), cases);
});

test('semantic-release majors are offered but never automerge, while its minors and patches still do', async () => {
  const consumer = join(dir, 'semantic-release-automerge-consumer.json');
  await writeFile(consumer, JSON.stringify({ extends: ['github>ai-ecoverse/slicc-shared-web'] }));
  const byHand = { automerge: false, platformAutomerge: false };
  const automatic = { automerge: true, platformAutomerge: true };
  assert.deepEqual(
    await automerged(consumer, 'semantic-release', [
      '25.0.9:26.0.0',
      '25.0.8:25.1.0',
      '25.0.8:25.0.9',
    ]),
    { '25.0.9:26.0.0': byHand, '25.0.8:25.1.0': automatic, '25.0.8:25.0.9': automatic }
  );
  assert.deepEqual(await automerged(consumer, '@semantic-release/npm', ['13.1.5:14.0.0']), {
    '13.1.5:14.0.0': byHand,
  });
});
