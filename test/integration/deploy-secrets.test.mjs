import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { dump, family, readDump, scratch, stepBash } from './pipeline-secrets-fixture.mjs';
import { steps } from './pipeline-steps.mjs';

const repo = fileURLToPath(new URL('../../', import.meta.url));
const workflow = readFileSync(join(repo, '.github', 'workflows', 'pipeline.yml'), 'utf8');
const declared = [
  ...workflow.match(/\n {4}secrets:\n((?: {6}.*\n)+)/)[1].matchAll(/^ {6}(\w+):$/gm),
].map((match) => match[1]);
const own = declared.filter((name) => !name.startsWith('PIPELINE_'));
const deploy = steps('deploy').find((step) => step.id === 'deploy');
const release = steps('release').find((step) => step.name === 'semantic-release');

function runStep(step, prefix, list, slots) {
  const dir = scratch('deploy-secrets-');
  const out = join(dir, 'dump.json');
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'npx'), `#!/bin/bash -p\n${dump(out)}\n`, { mode: 0o755 });
  const env = {
    PATH: `${bin}:${process.env.PATH}`,
    RUNNER_TEMP: dir,
    DEPLOY: dump(out),
    SLICC_PIPELINE_SECRETS: list,
    AWS_BEARER_TOKEN_BEDROCK: 'not-a-step-variable',
  };
  for (const [at, slot] of family(prefix).entries()) env[slot] = slots[at] ?? '';
  const result = spawnSync(stepBash, ['-p', '-e', '-c', step.run], {
    cwd: dir,
    env,
    encoding: 'utf8',
  });
  const seen = readDump(out)?.env;
  const secretsIn = (names) =>
    seen &&
    Object.fromEntries(names.filter((name) => name in seen).map((name) => [name, seen[name]]));
  return { ...result, seen, secretsIn };
}

test('without deploy-secrets the deploy step gives the command no secret, and the pipeline declares its own', () => {
  for (const name of ['AWS_BEARER_TOKEN_BEDROCK', 'SLICC_ISSUES_TOKEN', 'CLOUDFLARE_API_TOKEN'])
    assert.ok(declared.includes(name), name);
  assert.doesNotMatch(
    deploy.raw,
    /secrets\.(AWS_BEARER_TOKEN_BEDROCK|SLICC_ISSUES_TOKEN|CLOUDFLARE_API_TOKEN)/
  );
  const result = runStep(deploy, 'PIPELINE_DEPLOY_SECRET_', '', []);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(
    Object.keys(result.seen).filter(
      (key) => key.startsWith('PIPELINE_') || key === 'SLICC_PIPELINE_SECRETS'
    ),
    []
  );
  assert.equal(result.stderr, '');
});

test('with deploy-secrets, the deploy command gets only the listed names, from their slots by position', () => {
  const result = runStep(deploy, 'PIPELINE_DEPLOY_SECRET_', ' third\nDEPLOY_TOKEN  MISSING\n', [
    'third',
    'multi\nline',
  ]);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.secretsIn(['THIRD', 'DEPLOY_TOKEN', 'MISSING', 'OTHER']), {
    THIRD: 'third',
    DEPLOY_TOKEN: 'multi\nline',
  });
  assert.equal(
    result.stderr,
    '::warning title=Deploy secrets::entry 3 of deploy-secrets has no value in PIPELINE_DEPLOY_SECRET_3, so the deploy runs without it\n'
  );
  for (const name of own) {
    const refused = runStep(deploy, 'PIPELINE_DEPLOY_SECRET_', `THIRD ${name.toLowerCase()}`, [
      'third',
      'x',
    ]);
    assert.equal(refused.status, 1, name);
    assert.equal(refused.seen, undefined, name);
  }
});

for (const [label, step, prefix, title] of [
  ['deploy-secrets', deploy, 'PIPELINE_DEPLOY_SECRET_', 'Deploy secrets'],
  ['release-secrets', release, 'PIPELINE_RELEASE_SECRET_', 'Release secrets'],
]) {
  test(`${label} refuses a PIPELINE_ name, in any case, before its command runs, naming its position only`, () => {
    const passing = runStep(step, prefix, 'DEPLOY_TOKEN third', ['deploy', 'third']);
    assert.equal(passing.status, 0, passing.stderr);
    assert.deepEqual(passing.secretsIn(['DEPLOY_TOKEN', 'THIRD']), {
      DEPLOY_TOKEN: 'deploy',
      THIRD: 'third',
    });
    assert.equal(passing.stderr, '');
    for (const [list, entries] of [
      ['DEPLOY_TOKEN PIPELINE_TEST_SECRET_1', [2]],
      ['pipeline_test_secret_1\nTHIRD', [1]],
      ['DEPLOY_TOKEN Pipeline_Other THIRD PIPELINE_DEPLOY_SECRET_1', [2, 4]],
      ['PIPELINE_', [1]],
    ]) {
      const given = list
        .trim()
        .split(/\s+/)
        .map((_, at) => `value-${at}`);
      const failing = runStep(step, prefix, list, given);
      assert.equal(failing.status, 1, list);
      assert.equal(failing.seen, undefined, list);
      assert.deepEqual(
        failing.stderr.split('\n').filter(Boolean),
        entries.map(
          (entry) =>
            `::error title=${title}::entry ${entry} of ${label} starts with a prefix the step, the shell or the runner uses, so ${label} can't name it`
        ),
        list
      );
      assert.doesNotMatch(failing.stderr, /PIPELINE_|SECRET_|OTHER|value/i, list);
    }
  });
}
