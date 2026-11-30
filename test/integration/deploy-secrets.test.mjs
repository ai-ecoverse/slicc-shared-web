import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const repo = fileURLToPath(new URL('../../', import.meta.url));
const workflow = readFileSync(join(repo, '.github', 'workflows', 'pipeline.yml'), 'utf8');
const scriptOf = (name) =>
  workflow
    .match(new RegExp(`- name: ${name}\\n[\\s\\S]*?<<'EOF'\\n([\\s\\S]*?)\\n {10}EOF\\n`))[1]
    .replace(/^ {10}/gm, '');
const script = scriptOf('Secrets as environment variables');
const releaseScript = scriptOf('Release secrets as environment variables');
const declared = [
  ...workflow.match(/\n {4}secrets:\n((?: {6}.*\n)+)/)[1].matchAll(/^ {6}(\w+):$/gm),
]
  .map((match) => match[1])
  .filter((name) => !name.startsWith('PIPELINE_TEST_SECRET_'));

const secrets = {
  github_token: 'gh',
  ...Object.fromEntries(declared.map((name) => [name, name.toLowerCase()])),
  DEPLOY_TOKEN: 'deploy',
  OTHER: 'multi\nline',
  THIRD: 'third',
  PIPELINE_TEST_SECRET_1: 'slot-one-value',
  PIPELINE_OTHER: 'pipeline-other-value',
};

function runStep(source, variable, list) {
  return spawnSync(process.execPath, ['--input-type=module'], {
    input: source,
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      SECRETS: JSON.stringify(secrets),
      [variable]: list,
    },
  });
}

function exported(deploySecrets) {
  const run = runStep(script, 'DEPLOY_SECRETS', deploySecrets);
  assert.equal(run.status, 0, run.stderr);
  return run.stdout;
}

test('without deploy-secrets the deploy step exports no secret, and the pipeline declares its own', () => {
  for (const name of ['AWS_BEARER_TOKEN_BEDROCK', 'SLICC_ISSUES_TOKEN'])
    assert.ok(declared.includes(name), name);
  assert.equal(exported(''), '');
});

test('with deploy-secrets, the deploy step exports only the listed caller secrets', () => {
  assert.equal(
    exported(` third\nDEPLOY_TOKEN  MISSING github_token\n${declared.join('\n')}\n`),
    'DEPLOY_TOKEN<<SLICC_EOF\ndeploy\nSLICC_EOF\nTHIRD<<SLICC_EOF\nthird\nSLICC_EOF\n'
  );
});

for (const [label, source, variable, title] of [
  ['deploy-secrets', script, 'DEPLOY_SECRETS', 'Deploy secrets'],
  ['release-secrets', releaseScript, 'RELEASE_SECRETS', 'Release secrets'],
]) {
  test(`${label} refuses a PIPELINE_ name, in any case, before it exports anything, naming its position only`, () => {
    const passing = runStep(source, variable, 'DEPLOY_TOKEN third');
    assert.equal(passing.status, 0, passing.stderr);
    assert.equal(
      passing.stdout,
      'DEPLOY_TOKEN<<SLICC_EOF\ndeploy\nSLICC_EOF\nTHIRD<<SLICC_EOF\nthird\nSLICC_EOF\n'
    );
    assert.equal(passing.stderr, '');
    for (const [list, entries] of [
      ['DEPLOY_TOKEN PIPELINE_TEST_SECRET_1', [2]],
      ['pipeline_test_secret_1\nTHIRD', [1]],
      ['DEPLOY_TOKEN Pipeline_Other THIRD PIPELINE_TEST_SECRET_1', [2, 4]],
      ['PIPELINE_', [1]],
    ]) {
      const failing = runStep(source, variable, list);
      assert.equal(failing.status, 1, list);
      assert.equal(failing.stdout, '', list);
      assert.deepEqual(
        failing.stderr.split('\n').filter(Boolean),
        entries.map(
          (entry) =>
            `::error title=${title}::entry ${entry} of ${label} starts with a prefix the pipeline keeps for its own secrets, so the step exports nothing`
        ),
        list
      );
      assert.doesNotMatch(failing.stderr, /PIPELINE_|SECRET_|OTHER|value/i, list);
    }
  });
}
