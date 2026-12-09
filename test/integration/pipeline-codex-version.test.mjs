import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, matchesGlob, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { jobEnv, steps } from './pipeline-steps.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));
const workflow = '.github/workflows/pipeline.yml';
const text = readFileSync(join(root, workflow), 'utf8');
const preset = JSON.parse(readFileSync(join(root, 'default.json'), 'utf8'));
const codex = steps('reviewer').filter((step) => step.uses?.startsWith('openai/codex-action@'));

function version(step) {
  const value = step.with['codex-version'] ?? '';
  const name = /^\$\{\{ env\.([A-Z_]+) \}\}$/.exec(value)?.[1];
  return name ? (jobEnv('reviewer')[name] ?? '') : value;
}

test('every openai/codex-action step installs the same pinned Codex version', () => {
  assert.deepEqual(
    codex.map((step) => step.id),
    ['codex', 'codex-retry']
  );
  const files = readdirSync(join(root, '.github'), { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name));
  const uses = files.flatMap((file) =>
    (readFileSync(file, 'utf8').match(/uses: openai\/codex-action@/g) ?? []).map(() =>
      relative(root, file)
    )
  );
  assert.deepEqual(uses, [workflow, workflow]);
  for (const step of codex)
    assert.match(version(step), /^\d+\.\d+\.\d+$/, `${step.id} has no pinned codex-version`);
  assert.equal(new Set(codex.map((step) => step.with['codex-version'])).size, 1);
  assert.equal(version(codex[1]), version(codex[0]));
});

test('the preset bumps the Codex pin from its renovate annotation, after the minimum release age', () => {
  const pinned = version(codex[0]);
  const managers = preset.customManagers.filter((manager) =>
    manager.managerFilePatterns.some((pattern) => new RegExp(pattern.slice(1, -1)).test(workflow))
  );
  const found = managers.flatMap((manager) =>
    manager.matchStrings.flatMap((source) =>
      [...text.matchAll(new RegExp(source, 'g'))].map((match) => ({ ...match.groups, match }))
    )
  );
  const deps = found.filter((dep) => dep.depName === '@openai/codex');
  assert.equal(deps.length, 1);
  const [dep] = deps;
  assert.equal(dep.datasource, 'npm');
  assert.equal(dep.currentValue, pinned);
  const name = /env\.([A-Z_]+)/.exec(codex[0].with['codex-version'])[1];
  assert.ok(dep.match[0].endsWith(`\n      ${name}: ${pinned}`), dep.match[0]);
  assert.equal(preset.minimumReleaseAge, '7 days');
  const matches = (patterns = []) =>
    patterns.some((pattern) => pattern === dep.depName || matchesGlob(dep.depName, pattern));
  const lowered = preset.packageRules.filter(
    (rule) =>
      'minimumReleaseAge' in rule &&
      !rule.matchUpdateTypes &&
      (matches(rule.matchPackageNames) || matches(rule.matchDepNames))
  );
  assert.deepEqual(lowered, []);
  for (const manager of managers) assert.equal(manager.minimumReleaseAge, undefined);
});
