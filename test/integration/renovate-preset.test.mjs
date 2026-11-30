import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { matchesGlob } from 'node:path';
import { test } from 'node:test';

const preset = JSON.parse(readFileSync(new URL('../../default.json', import.meta.url), 'utf8'));
const names = ['@ai-ecoverse/slicc-shared-web', 'ai-ecoverse/slicc-shared-web'];

function enabled(packageName, updateType) {
  let result = true;
  for (const rule of preset.packageRules) {
    if (!('enabled' in rule)) continue;
    const patterns = rule.matchPackageNames ?? [];
    if (!patterns.some((p) => p === packageName || matchesGlob(packageName, p))) continue;
    if (rule.matchUpdateTypes && !rule.matchUpdateTypes.includes(updateType)) continue;
    result = rule.enabled;
  }
  return result;
}

test('slicc-shared-web majors are never offered, as the npm package or as the workflow ref', () => {
  for (const name of names) assert.equal(enabled(name, 'major'), false, name);
});

test('slicc-shared-web minors and patches still update', () => {
  for (const name of names) {
    for (const updateType of ['minor', 'patch'])
      assert.equal(enabled(name, updateType), true, `${name} ${updateType}`);
  }
});

test('the rule disables only majors and is not an allowedVersions cap', () => {
  const rule = preset.packageRules.find(
    (r) => r.enabled === false && names.every((n) => r.matchPackageNames?.includes(n))
  );
  assert.ok(rule);
  assert.deepEqual(rule.matchUpdateTypes, ['major']);
  assert.equal(rule.allowedVersions, undefined);
});

test('the slicc-shared-web package and workflow ref update together in one PR', () => {
  const rule = preset.packageRules.find(
    (r) => r.groupName && names.every((n) => r.matchPackageNames?.includes(n))
  );
  assert.equal(rule?.groupName, 'slicc-shared-web');
});

function postUpdateOptions(upgrade) {
  let result = preset.postUpdateOptions ?? [];
  for (const rule of preset.packageRules) {
    if (!('postUpdateOptions' in rule)) continue;
    if (rule.matchManagers && !rule.matchManagers.includes(upgrade.manager)) continue;
    if (rule.matchPackageNames && !rule.matchPackageNames.includes(upgrade.depName)) continue;
    result = rule.postUpdateOptions;
  }
  return result;
}

function branchPostUpdateOptions(upgrades) {
  const [first] = [...upgrades].sort((a, b) =>
    a.depName < b.depName ? -1 : a.depName > b.depName ? 1 : 0
  );
  return postUpdateOptions(first);
}

test('a Go module update runs go mod tidy and rewrites import paths', () => {
  const options = postUpdateOptions({ manager: 'gomod', depName: 'github.com/pion/webrtc/v4' });
  assert.ok(options.includes('gomodTidy'));
  assert.ok(options.includes('gomodUpdateImportPaths'));
});

test('a group that moves an npm package with its Go module still tidies go.sum', () => {
  const options = branchPostUpdateOptions([
    { manager: 'gomod', depName: 'github.com/ai-ecoverse/slicc-browsers' },
    { manager: 'npm', depName: '@ai-ecoverse/slicc-browsers' },
  ]);
  assert.ok(options.includes('gomodTidy'));
  assert.ok(options.includes('gomodUpdateImportPaths'));
});

function minimumReleaseAge(depName, updateType) {
  let result = preset.minimumReleaseAge;
  for (const rule of preset.packageRules) {
    if (!('minimumReleaseAge' in rule)) continue;
    const patterns = rule.matchPackageNames ?? rule.matchDepNames;
    if (patterns && !patterns.some((pattern) => matchesGlob(depName, pattern))) continue;
    if (rule.matchUpdateTypes && !rule.matchUpdateTypes.includes(updateType)) continue;
    result = rule.minimumReleaseAge;
  }
  return result;
}

function minutes(duration) {
  const [, amount, unit] = /^(\d+) (minute|hour|day)s?$/.exec(duration);
  return Number(amount) * { minute: 1, hour: 60, day: 1440 }[unit];
}

test('the slicc-shared-web package and workflow ref wait out a stale GitHub tag list, by the same age', () => {
  for (const updateType of ['minor', 'patch']) {
    const ages = names.map((name) => minimumReleaseAge(name, updateType));
    assert.equal(ages[0], ages[1], updateType);
    assert.ok(minutes(ages[0]) >= 60, `${updateType} ${ages[0]}`);
  }
});

function satisfiesBelow(version, range) {
  const [, bound] = /^<(\d+)$/.exec(range);
  const [major] = version.split('.').map(Number);
  return major < Number(bound);
}

test('semantic-release is held below 26: 26.0.0 and 26.0.1 are blocked, 25.0.9 is allowed', () => {
  const rules = preset.packageRules.filter((r) =>
    r.matchPackageNames?.includes('semantic-release')
  );
  const hold = rules.find((r) => 'allowedVersions' in r);
  assert.deepEqual(Object.keys(hold), ['description', 'matchPackageNames', 'allowedVersions']);
  assert.deepEqual(hold.matchPackageNames, ['semantic-release']);
  assert.equal(hold.allowedVersions, '<26');
  assert.equal(rules.filter((r) => 'allowedVersions' in r).length, 1);
  for (const version of ['26.0.0', '26.0.1'])
    assert.equal(satisfiesBelow(version, hold.allowedVersions), false, version);
  assert.equal(satisfiesBelow('25.0.9', hold.allowedVersions), true);
  for (const phrase of ['held below 26', 'until'])
    assert.ok(hold.description.includes(phrase), phrase);
});

const plugins = ['@semantic-release/npm', '@semantic-release/git'];

test('majors of the semantic-release plugins are held with semantic-release, minors and patches update', () => {
  const rule = preset.packageRules.find(
    (r) =>
      r.enabled === false &&
      plugins.every((n) => r.matchPackageNames?.some((p) => matchesGlob(n, p)))
  );
  assert.ok(rule);
  assert.deepEqual(rule.matchUpdateTypes, ['major']);
  assert.equal(rule.allowedVersions, undefined);
  assert.equal(
    rule.matchPackageNames.some((p) => matchesGlob('semantic-release', p)),
    false
  );
  for (const phrase of ['held with semantic-release', 'lifted together'])
    assert.ok(rule.description.includes(phrase), phrase);
  for (const name of plugins) {
    assert.equal(enabled(name, 'major'), false, `${name} major`);
    for (const updateType of ['minor', 'patch'])
      assert.equal(enabled(name, updateType), true, `${name} ${updateType}`);
  }
});

test('the rule against majors of slicc-shared-web keeps its match, its enabled false and its contract', () => {
  const rule = preset.packageRules.find((r) =>
    r.description?.startsWith('Never offer a major of slicc-shared-web')
  );
  assert.ok(rule);
  assert.deepEqual(rule.matchPackageNames, names);
  assert.deepEqual(rule.matchUpdateTypes, ['major']);
  assert.equal(rule.enabled, false);
  for (const phrase of [
    'Never offer a major of slicc-shared-web',
    'a repo moves to the next major by hand',
  ])
    assert.ok(rule.description.includes(phrase), phrase);
});
