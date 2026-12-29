import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  before,
  canaries,
  dump,
  exportBlock,
  family,
  launches,
  mark,
  noLeak as noLeakOf,
  prepare,
  readDump,
  root0,
  runnerFiles,
  scratch,
  sharedBlock,
  shellOf,
  snapshot,
  states,
  stepBash,
  values,
  violations,
} from './pipeline-secrets-fixture.mjs';
import { evaluate, job, jobEnv, steps } from './pipeline-steps.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));
const workflow = readFileSync(join(root, '.github/workflows/pipeline.yml'), 'utf8');
const jobNames = [
  ...workflow.slice(workflow.indexOf('\njobs:\n')).matchAll(/^ {2}([a-z][\w-]*):$/gm),
].map((match) => match[1]);
const labelOf = (step) =>
  step.name ?? step.id ?? step.uses?.replace(/@.*/, '') ?? step.run.split('\n')[0];
const keyed = jobNames.flatMap((name) => {
  const seen = {};
  return steps(name).map((step) => {
    const label = labelOf(step);
    seen[label] = (seen[label] ?? 0) + 1;
    return {
      job: name,
      step,
      key: `${name} › ${label}${seen[label] > 1 ? ` #${seen[label]}` : ''}`,
    };
  });
});
const byKey = (key) => {
  const found = keyed.find((entry) => entry.key === key);
  assert.ok(found, `no step ${key}`);
  return found.step;
};
const declaredSecrets = [
  ...workflow.match(/\n {4}secrets:\n((?: {6}.*\n)+)/)[1].matchAll(/^ {6}(\w+):$/gm),
].map((match) => match[1]);
const own = declaredSecrets.filter((name) => !name.startsWith('PIPELINE_'));

const kinds = {
  test: {
    key: 'test › Integration tests #2',
    slotPrefix: 'PIPELINE_TEST_SECRET_',
    input: 'test-secrets',
    title: 'Test secrets',
    level: 'warning',
    without: 'so the tests run without it',
    commandVar: 'TEST',
  },
  deploy: {
    key: 'deploy › Deploy to staging',
    slotPrefix: 'PIPELINE_DEPLOY_SECRET_',
    input: 'deploy-secrets',
    title: 'Deploy secrets',
    level: 'warning',
    without: 'so the deploy runs without it',
    commandVar: 'DEPLOY',
  },
  release: {
    key: 'release › semantic-release',
    slotPrefix: 'PIPELINE_RELEASE_SECRET_',
    input: 'release-secrets',
    title: 'Release secrets',
    level: 'error',
    without: 'so the release stops before semantic-release runs',
  },
  after: {
    key: 'release › After release',
    slotPrefix: 'PIPELINE_RELEASE_SECRET_',
    input: 'release-secrets',
    title: 'Release secrets',
    level: 'error',
    without: 'so after-release does not run',
    commandVar: 'AFTER_RELEASE',
  },
};
for (const kind of Object.values(kinds)) {
  kind.step = byKey(kind.key);
  kind.slots = family(kind.slotPrefix);
}
const slotSteps = Object.values(kinds).map((kind) => kind.key);
const input = 'SLICC_PIPELINE_SECRETS';
const executed = ['deploy', 'release', 'after'];

function fakeBin(dir, kind, out, code) {
  const bin = join(dir, 'fake-bin');
  mkdirSync(bin);
  writeFileSync(
    join(bin, 'git'),
    '#!/bin/bash -p\nif [ "$1" = tag ]; then printf \'v1.2.3\\n\'; fi\nexit 0\n',
    { mode: 0o755 }
  );
  if (kind === 'release')
    writeFileSync(join(bin, 'npx'), `#!/bin/bash -p\n${dump(out, code)}\n`, { mode: 0o755 });
  return bin;
}

function run(kindName, options = {}) {
  const kind = kinds[kindName];
  const dir = scratch(options.scratch ?? 'pipeline-secrets-guard-');
  const work = join(dir, 'work');
  mkdirSync(join(work, 'harness'), { recursive: true });
  writeFileSync(join(work, 'harness', 'shard.cjs'), '');
  const temp = join(dir, 'temp');
  mkdirSync(temp);
  const out = join(dir, 'dump.json');
  const script = join(dir, 'step.sh');
  writeFileSync(script, `${options.run ?? kind.step.run}\n`);
  const code = options.code ?? 0;
  const bin = fakeBin(dir, kindName, out, code);
  const fixture = options.canaries
    ? canaries({
        dir,
        fakeBin: bin,
        slots: kind.slots,
        declared: options.declared ?? [],
        isCommand: kind.commandVar
          ? `[ "\${BASH_EXECUTION_STRING-}" = "$${kind.commandVar}" ]`
          : 'false',
      })
    : undefined;
  const state = options.state ?? { kind: 'file', bytes: '' };
  const env = {
    PATH: `${fixture ? `${fixture.bin}:` : ''}${bin}:${process.env.PATH}`,
    HOME: process.env.HOME,
    RUNNER_TEMP: temp,
    GITHUB_RUN_ID: '4242',
    ...fixture?.env,
  };
  const command = `${options.prefix ?? ''}${dump(out, code)}`;
  if (kindName === 'test')
    Object.assign(env, {
      TEST: command,
      GLOB: 'test/none/*.test.mjs',
      FILES: '',
      SHARD: '0',
      EXTRA_NODE_OPTIONS: '',
      STAGING_URL: '',
      SLICC_ARTIFACTS: '',
      FLAKY_RETRY: '0',
      FLAKY: '',
      STRICT: '',
      SHA: 'cafe',
      TIMEOUT_MINUTES: '20',
      DISPLAY: ':42',
    });
  if (kindName === 'deploy') env.DEPLOY = command;
  if (kindName === 'after') env.AFTER_RELEASE = command;
  if (kindName === 'release') env.GITHUB_TOKEN = 'job-token';
  const paths = {};
  for (const name of runnerFiles) {
    paths[name] = join(dir, name.toLowerCase());
    prepare(paths[name], state);
    if (state.kind !== 'unset') env[name] = paths[name];
  }
  const given = options.slots ?? [];
  env[input] = options.names ?? '';
  for (const [at, slot] of kind.slots.entries()) env[slot] = given[at] ?? '';
  Object.assign(env, options.env);
  const [, ...flags] = shellOf(kind.step).replace(' {0}', '').split(' ');
  const result = spawnSync(stepBash, [...flags, script], { cwd: work, env, encoding: 'utf8' });
  const after = Object.fromEntries(runnerFiles.map((name) => [name, snapshot(paths[name])]));
  const seen = readDump(out);
  return {
    ...result,
    kind,
    dump: seen,
    dumps: [seen].filter(Boolean),
    dir,
    work,
    out,
    after,
    env,
    given,
    fixture,
  };
}

const noLeak = (result, allowed = result.given) =>
  noLeakOf(result, allowed, { slotPrefix: result.kind.slotPrefix, input });

const known = [...Object.keys(values), 'LEFTHOOK', 'MISSING', 'EMPTY', 'A1', 'A8', 'API_TOKEN'];

function delivered(result, expected) {
  assert.ok(result.dump, `the command did not run: ${result.stderr}`);
  const got = Object.fromEntries(
    Object.entries(result.dump.env).filter(([key]) => known.includes(key))
  );
  assert.deepEqual(got, expected);
}

function refused(result, line) {
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.dump, undefined, 'the command ran');
  assert.ok(
    result.stderr.includes(`::error title=${result.kind.title}::${line}`),
    `${line}\n${result.stderr}`
  );
  noLeak(result, []);
}

const launcherOf = (kindName, env) =>
  kindName === 'release'
    ? ['npx', 'semantic-release']
    : ['bash', '-eo', 'pipefail', '-c', env[kinds[kindName].commandVar]];

test('no step reads the whole secrets object or indexes it, and every secret a step reads is one the pipeline declares', () => {
  assert.doesNotMatch(workflow, /toJSON\(\s*secrets\s*\)/i);
  assert.doesNotMatch(workflow, /(?<![\w.-])secrets\s*\[/i);
  const anyCase = [...workflow.matchAll(/(?<![\w.-])secrets\s*\.\s*([A-Za-z_][\w-]*)/gi)];
  for (const [match] of anyCase) assert.match(match, /^secrets\.[A-Z_][A-Z0-9_]*$/, match);
  const contexts = [...workflow.matchAll(/\$\{\{([^}]*)\}\}/g)].map((match) => match[1]);
  for (const expression of contexts)
    assert.doesNotMatch(expression, /(?<![\w.-])secrets(?!\.[A-Z_])/i, expression);
  const top = workflow.slice(workflow.indexOf('\nenv:\n'), workflow.indexOf('\njobs:\n'));
  assert.ok(top.startsWith('\nenv:\n'));
  assert.doesNotMatch(top, /secrets/i);
  assert.doesNotMatch(workflow, /\$\{\{[^}]*(?<![\w.-])secrets\b(?!\.[A-Za-z_])[^}]*\}\}/);
  const read = [...workflow.matchAll(/(?<![\w.-])secrets\.([A-Za-z_][\w-]*)/g)].map(
    (match) => match[1]
  );
  assert.ok(read.length > 30, String(read.length));
  for (const name of read) assert.ok(declaredSecrets.includes(name), name);
  assert.deepEqual(own, ['AWS_BEARER_TOKEN_BEDROCK', 'SLICC_ISSUES_TOKEN', 'CLOUDFLARE_API_TOKEN']);
  assert.deepEqual(
    declaredSecrets.filter((name) => name.startsWith('PIPELINE_')),
    ['TEST', 'DEPLOY', 'RELEASE'].flatMap((name) => family(`PIPELINE_${name}_SECRET_`))
  );
  const block = workflow.slice(
    workflow.indexOf('\n    secrets:\n'),
    workflow.indexOf('\npermissions:')
  );
  assert.equal(block.match(/required: false/g).length, declaredSecrets.length);
  assert.doesNotMatch(workflow, /PIPELINE_(TEST|DEPLOY|RELEASE)_SECRET_(9|\d\d)/);
});

test('each slot family is read only in the env of the steps that run its command, never at job or workflow level, and none of those steps names a runner file', () => {
  const head = workflow.slice(0, workflow.indexOf('\njobs:\n'));
  assert.doesNotMatch(head.slice(head.indexOf('\npermissions:')), /PIPELINE_/);
  for (const name of jobNames) {
    const header = job(name).split(/\n {6}- /)[0];
    assert.doesNotMatch(header, /PIPELINE_|secrets\s*\./i, name);
    assert.deepEqual(
      Object.keys(jobEnv(name)).filter((key) => key.startsWith('PIPELINE_')),
      []
    );
  }
  const owners = {
    PIPELINE_TEST_SECRET_: ['test › Integration tests #2'],
    PIPELINE_DEPLOY_SECRET_: ['deploy › Deploy to staging'],
    PIPELINE_RELEASE_SECRET_: ['release › semantic-release', 'release › After release'],
  };
  for (const { key, step } of keyed) {
    for (const [prefix, keys] of Object.entries(owners)) {
      if (!keys.includes(key)) {
        assert.ok(!step.raw.includes(prefix), `${key} mentions ${prefix}`);
        continue;
      }
      const lines = step.lines.filter((line) => line.startsWith(`          ${prefix}`));
      assert.deepEqual(
        step.lines.filter((line) => line.includes(prefix) && !lines.includes(line)),
        [`          slicc_family=${prefix}`],
        key
      );
      assert.deepEqual(
        lines,
        family(prefix).map((slot) => `          ${slot}: \${{ secrets.${slot} }}`),
        key
      );
      assert.deepEqual(
        Object.keys(step.env).filter((env) => env.startsWith('PIPELINE_')),
        family(prefix)
      );
      assert.doesNotMatch(
        step.raw,
        /GITHUB_ENV|GITHUB_OUTPUT|GITHUB_PATH|GITHUB_STEP_SUMMARY/,
        key
      );
      assert.equal(shellOf(step), '/bin/bash -p -e {0}', key);
    }
  }
});

test("the pipeline's own secrets are read only by the steps that use them", () => {
  const readers = {};
  for (const { key, step } of keyed)
    for (const [, name] of step.raw.matchAll(/\bsecrets\.([A-Za-z_]\w*)/g))
      if (own.includes(name)) readers[name] = [...new Set([...(readers[name] ?? []), key])];
  assert.deepEqual(readers, {
    AWS_BEARER_TOKEN_BEDROCK: [
      'plan › bedrock',
      'reviewer › claude',
      'reviewer › claude-retry',
      'reviewer › codex',
      'reviewer › codex-retry',
    ],
    CLOUDFLARE_API_TOKEN: ['post › Screenshots to R2'],
    SLICC_ISSUES_TOKEN: ["post › node --input-type=module <<'EOF'"],
  });
  assert.equal(
    byKey('plan › bedrock').env.BEDROCK,
    "${{ secrets.AWS_BEARER_TOKEN_BEDROCK != '' }}"
  );
  assert.equal(byKey('plan › bedrock').run, 'echo "bedrock=$BEDROCK" >> "$GITHUB_OUTPUT"');
});

const classes = {
  'lint › checkout': 'pipeline',
  "lint › Stop the timed-out checkout's git": 'pipeline',
  'lint › actions/checkout': 'pipeline',
  'lint › node': 'pipeline',
  'lint › actions/setup-node': 'pipeline',
  'lint › Install': 'pr',
  'lint › Lint': 'pr',
  'plan › bedrock': 'pipeline',
  'plan › checkout': 'pipeline',
  "plan › Stop the timed-out checkout's git": 'pipeline',
  'plan › actions/checkout': 'pipeline',
  'plan › node': 'pipeline',
  'plan › actions/setup-node': 'pipeline',
  'plan › chrome': 'pipeline',
  'plan › shards': 'pipeline',
  'plan › slicc-model': 'pipeline',
  'plan › pick': 'pipeline',
  'plan › actions/upload-artifact': 'pipeline',
  'plan › split': 'pipeline',
  'plan › bots': 'pipeline',
  'plan › reviewers': 'pipeline',
  'plan › review': 'pipeline',
  'plan › unchanged': 'pipeline',
  'plan › flaky': 'pipeline',
  'deploy › checkout': 'pipeline',
  "deploy › Stop the timed-out checkout's git": 'pipeline',
  'deploy › actions/checkout': 'pipeline',
  'deploy › node': 'pipeline',
  'deploy › actions/setup-node': 'pipeline',
  'deploy › Install': 'pr',
  'deploy › Deploy to staging': 'pr',
  'deploy › Publish the environment url': 'pipeline',
  'test › checkout': 'pipeline',
  "test › Stop the timed-out checkout's git": 'pipeline',
  'test › actions/checkout': 'pipeline',
  'test › node': 'pipeline',
  'test › actions/setup-node': 'pipeline',
  'test › downloads': 'pipeline',
  'test › Install': 'pr',
  'test › actions/cache/restore': 'pipeline',
  'test › actions/download-artifact': 'pipeline',
  'test › actions/download-artifact #2': 'pipeline',
  'test › browser': 'pipeline',
  'test › browser-cache': 'pipeline',
  'test › Chrome': 'pr',
  'test › slicc-flaky': 'pipeline',
  'test › Integration tests': 'pr',
  'test › Integration tests #2': 'pr',
  'test › actions/upload-artifact': 'pipeline',
  'test › actions/upload-artifact #2': 'pipeline',
  'test › actions/upload-artifact #3': 'pipeline',
  'windows › checkout': 'pipeline',
  "windows › Stop the timed-out checkout's git": 'pipeline',
  'windows › actions/checkout': 'pipeline',
  'windows › node': 'pipeline',
  'windows › actions/setup-node': 'pipeline',
  'windows › Install': 'pr',
  'windows › Windows tests': 'pr',
  'integration › actions/download-artifact': 'pipeline',
  'integration › actions/download-artifact #2': 'pipeline',
  'integration › actions/upload-artifact': 'pipeline',
  'integration › node': 'pipeline',
  'integration › actions/setup-node': 'pipeline',
  'integration › slicc-flaky': 'pipeline',
  'integration › Flaky verdict': 'pipeline',
  "integration › node --input-type=module <<'EOF'": 'pipeline',
  'flaky › actions/download-artifact': 'pipeline',
  'flaky › node': 'pipeline',
  'flaky › actions/setup-node': 'pipeline',
  'flaky › slicc-flaky': 'pipeline',
  'flaky › Flaky report': 'pipeline',
  'context › checkout': 'pipeline',
  "context › Stop the timed-out checkout's git": 'pipeline',
  'context › actions/checkout': 'pipeline',
  'context › node': 'pipeline',
  'context › actions/setup-node': 'pipeline',
  'context › The pull request, from git and the event': 'pipeline',
  'context › Comments, reviews, issues and pull requests, as far as the API allows': 'pipeline',
  'context › actions/upload-artifact': 'pipeline',
  'reviewer › checkout': 'pipeline',
  "reviewer › Stop the timed-out checkout's git": 'pipeline',
  'reviewer › actions/checkout': 'pipeline',
  'reviewer › checkout-base': 'pipeline',
  "reviewer › Stop the timed-out checkout's git #2": 'pipeline',
  'reviewer › actions/checkout #2': 'pipeline',
  'reviewer › node': 'pipeline',
  'reviewer › actions/setup-node': 'pipeline',
  'reviewer › Install': 'pr',
  'reviewer › actions/download-artifact': 'pipeline',
  'reviewer › actions/download-artifact #2': 'pipeline',
  'reviewer › actions/download-artifact #3': 'pipeline',
  'reviewer › browser': 'pipeline',
  'reviewer › browser-cache': 'pipeline',
  'reviewer › Four browsers': 'pr',
  'reviewer › Prompt': 'pipeline',
  'reviewer › claude-code': 'pipeline',
  'reviewer › claude': 'pr',
  'reviewer › Claude outcome': 'pipeline',
  'reviewer › claude-retry': 'pr',
  'reviewer › Claude retry outcome': 'pipeline',
  'reviewer › printf \'%s\' "$FINDINGS" > "$RUNNER_TEMP/review/findings.json"': 'pipeline',
  'reviewer › Codex on Bedrock': 'pipeline',
  'reviewer › codex': 'pr',
  'reviewer › Codex outcome': 'pipeline',
  'reviewer › codex-retry': 'pr',
  'reviewer › Codex retry outcome': 'pipeline',
  'reviewer › printf \'%s\' "$FINDINGS" > "$RUNNER_TEMP/review/findings.json" #2': 'pipeline',
  'reviewer › actions/upload-artifact': 'pipeline',
  'post › actions/download-artifact': 'pipeline',
  'post › actions/download-artifact #2': 'pipeline',
  'post › node': 'pipeline',
  'post › actions/setup-node': 'pipeline',
  'post › Screenshots to R2': 'pipeline',
  "post › node --input-type=module <<'EOF'": 'pipeline',
  'carry › node': 'pipeline',
  'carry › actions/setup-node': 'pipeline',
  "carry › node --input-type=module <<'EOF'": 'pipeline',
  'review › actions/download-artifact': 'pipeline',
  'review › actions/download-artifact #2': 'pipeline',
  'review › verdict': 'pipeline',
  'review › mkdir -p "$RUNNER_TEMP/approved"': 'pipeline',
  'review › actions/upload-artifact': 'pipeline',
  'release › checkout': 'pipeline',
  "release › Stop the timed-out checkout's git": 'pipeline',
  'release › actions/checkout': 'pipeline',
  'release › node': 'pipeline',
  'release › actions/setup-node': 'pipeline',
  'release › Install': 'pr',
  'release › semantic-release': 'pr',
  'release › released': 'pipeline',
  'release › attest': 'pipeline',
  'release › Attach the attestation bundle to the release': 'pipeline',
  'release › After release': 'pr',
  'model › checkout': 'pipeline',
  "model › Stop the timed-out checkout's git": 'pipeline',
  'model › actions/checkout': 'pipeline',
  'model › node': 'pipeline',
  'model › actions/setup-node': 'pipeline',
  'model › slicc-model': 'pipeline',
  'model › build': 'pipeline',
  'model › actions/upload-artifact': 'pipeline',
  'downloads › checkout': 'pipeline',
  "downloads › Stop the timed-out checkout's git": 'pipeline',
  'downloads › actions/checkout': 'pipeline',
  'downloads › key': 'pipeline',
  'downloads › queued': 'pipeline',
  'downloads › dawidd6/action-download-artifact': 'pipeline',
  'downloads › node': 'pipeline',
  'downloads › actions/setup-node': 'pipeline',
  'downloads › restore': 'pipeline',
  'downloads › fill': 'pipeline',
  'downloads › actions/cache/save': 'pipeline',
  'downloads › chrome': 'pipeline',
  'downloads › browser': 'pipeline',
  'downloads › browser-cache': 'pipeline',
  'downloads › browser-install': 'pr',
  'downloads › actions/cache/save #2': 'pipeline',
};
const reviewAgents = [
  'reviewer › claude',
  'reviewer › claude-retry',
  'reviewer › codex',
  'reviewer › codex-retry',
];

test('no step that reads a secret follows a step that runs pull request or caller code, except the slot steps and the reviewer agents the README accepts; every step is classified', () => {
  assert.deepEqual(
    keyed.map((entry) => entry.key),
    Object.keys(classes),
    'a step was added, removed or renamed: classify it in this list'
  );
  for (const [key, kind] of Object.entries(classes))
    assert.ok(['pr', 'pipeline'].includes(kind), key);
  for (const key of ['lint › Install', 'deploy › Install', 'test › Install', 'release › Install'])
    assert.equal(classes[key], 'pr', key);
  for (const { key, step } of keyed)
    if (
      /-c "\$INSTALL"|Invoke-Expression \$env:INSTALL|\bnpx semantic-release\b|\$\{\{ inputs\.(lint|deploy|test|windows-test|review-browser|after-release) \}\}/.test(
        step.raw
      )
    )
      assert.equal(classes[key], 'pr', `${key} runs pull request or caller code`);
  const readers = keyed.filter(({ step }) => /\bsecrets\./.test(step.raw));
  const late = [];
  for (const { job: name, key, step } of readers) {
    const earlier = keyed.filter((entry) => entry.job === name).map((entry) => entry.key);
    const pr = earlier.slice(0, earlier.indexOf(key)).filter((other) => classes[other] === 'pr');
    if (pr.length === 0) continue;
    if (slotSteps.includes(key)) {
      const read = [...step.raw.matchAll(/\bsecrets\.(\w+)/g)].map((match) => match[1]);
      assert.ok(
        read.every((secret) => /^PIPELINE_(TEST|DEPLOY|RELEASE)_SECRET_[1-8]$/.test(secret)),
        key
      );
      continue;
    }
    late.push(key);
  }
  assert.deepEqual(late, reviewAgents);
  assert.equal(keyed.find((entry) => entry.job === 'plan').key, 'plan › bedrock');
  assert.deepEqual(
    keyed.filter((entry) => entry.job === 'plan' && classes[entry.key] === 'pr'),
    []
  );
  const readme = readFileSync(join(root, 'README.md'), 'utf8');
  assert.match(
    readme,
    /The reviewers run the pull request's code \(`install`, `review-browser`\) in the job that then hands the Bedrock token to the agents, so a pull request's code can read the token\. That is accepted/
  );
});

test('the four slot steps run one name check, byte for byte, after a five-line header, and export the values only right before their command', () => {
  const parts = Object.fromEntries(
    Object.entries(kinds).map(([name, kind]) => [name, sharedBlock(kind.step.run)])
  );
  const [first, ...others] = Object.values(parts);
  for (const other of others) assert.equal(other.block, first.block);
  for (const [name, kind] of Object.entries(kinds)) {
    assert.equal(
      parts[name].header,
      `slicc_input=${kind.input}\nslicc_title='${kind.title}'\nslicc_family=${kind.slotPrefix}\nslicc_level=${kind.level}\nslicc_without='${kind.without}'\n`,
      name
    );
    assert.equal(parts[name].rest.split(exportBlock).length, 2, name);
    assert.equal(kind.step.env[input], `\${{ inputs.${kind.input} }}`, name);
  }
  assert.equal(parts.deploy.rest, `${exportBlock}bash -eo pipefail -c "$DEPLOY"`);
  assert.ok(
    parts.after.rest.endsWith(
      `${exportBlock}export RELEASE_VERSION\nbash -eo pipefail -c "$AFTER_RELEASE"`
    )
  );
  assert.ok(
    parts.release.rest.endsWith(
      `status=0\n(\n${exportBlock}REAL_GIT="$(command -v git)" REAL_NPM="$real_npm" PATH="$shim:$PATH" npx semantic-release\n) || status=$?\nexit "$status"`
    )
  );
  assert.ok(
    parts.test.rest.endsWith(
      `${exportBlock}if [ "$FLAKY_RETRY" -gt 0 ]; then\n  node "$RUNNER_TEMP/slicc-flaky.mjs" retry\nelse\n  bash -eo pipefail -c "$TEST"\nfi`
    )
  );
  assert.doesNotMatch(first.block, /\$\((?!\()|`|<\(|>\(|<<|\|\s*[a-z]|>\s*[^&\s]/);
  assert.deepEqual(Object.keys(kinds.deploy.step.env), ['DEPLOY', input, ...kinds.deploy.slots]);
  assert.deepEqual(Object.keys(kinds.release.step.env), [
    'GITHUB_TOKEN',
    input,
    ...kinds.release.slots,
  ]);
  assert.deepEqual(Object.keys(kinds.after.step.env), [
    'AFTER_RELEASE',
    input,
    ...kinds.after.slots,
  ]);
  const reserved = /slicc_reserved=" ([^"]*) "/.exec(first.block)[1].split(' ');
  for (const kind of Object.values(kinds))
    for (const name of Object.keys(kind.step.env).filter(
      (key) =>
        !key.startsWith('PIPELINE_') && !key.startsWith('GITHUB_') && !key.startsWith('SLICC_')
    ))
      assert.ok(reserved.includes(name), name);
  for (const name of [
    'REAL_GIT',
    'REAL_NPM',
    'GIT_RETRY_DELAY_MS',
    'NPM_RETRY_DELAY_MS',
    'RELEASE_VERSION',
  ])
    assert.ok(reserved.includes(name), name);
});

test('a value with a line equal to any delimiter the pipeline or the runner uses arrives whole under its own name and splits no record', () => {
  const delimiters = [
    ...new Set([...workflow.matchAll(/<<-?\s*['"]?([A-Za-z_]\w*)['"]?/g)].map((match) => match[1])),
  ];
  assert.deepEqual(delimiters, ['EOF']);
  assert.doesNotMatch(workflow, /SLICC_EOF/);
  const all = [...delimiters, 'SLICC_EOF', `ghadelimiter_${randomUUID()}`];
  const value = [
    mark('first'),
    ...all.flatMap((delimiter) => [
      delimiter,
      `INJECTED<<${delimiter}`,
      `PATH<<${delimiter}`,
      `INJECTED=${delimiter}`,
    ]),
    'INJECTED=1',
    mark('last'),
  ].join('\n');
  for (const kindName of Object.keys(kinds)) {
    const result = run(kindName, {
      names: 'MULTI DECLARED',
      slots: [value, values.DECLARED],
      state: { kind: 'file', bytes: 'EARLY=1\n' },
    });
    assert.equal(result.status, 0, `${kindName} ${result.stderr}`);
    delivered(result, { MULTI: value, DECLARED: values.DECLARED });
    assert.equal(result.dump.env.INJECTED, undefined, kindName);
    assert.ok(!result.dump.env.PATH.includes('ghadelimiter_'), kindName);
    for (const file of runnerFiles)
      assert.deepEqual(
        result.after[file],
        before({ kind: 'file', bytes: 'EARLY=1\n' }),
        `${kindName} ${file}`
      );
    noLeak(result);
  }
});

test('canaries: BASH_ENV, exported functions named like the prelude builtins, a canary for every command name on PATH and NODE_PATH never run with a slot in the environment in the deploy and release steps, and only their launchers hold a declared value', () => {
  for (const kindName of executed) {
    const declared = ['DECLARED', 'HEREDOC'];
    const result = run(kindName, {
      names: 'DECLARED HEREDOC',
      slots: [values.DECLARED, values.HEREDOC],
      canaries: true,
      declared,
    });
    assert.equal(result.status, 0, `${kindName} ${result.stderr}`);
    delivered(result, { DECLARED: values.DECLARED, HEREDOC: values.HEREDOC });
    noLeak(result);
    const records = result.fixture.records();
    assert.ok(result.fixture.count > 50, String(result.fixture.count));
    assert.ok(!records.some((entry) => entry.label.startsWith('node-path:')), kindName);
    assert.ok(!records.some((entry) => entry.label.startsWith('function:')), kindName);
    const accepted = [launcherOf(kindName, result.env)];
    assert.deepEqual(
      records
        .filter((entry) => launches(entry, accepted))
        .map((entry) => [entry.label, entry.declared]),
      [[`exe:${accepted[0][0]}`, true]],
      kindName
    );
    assert.deepEqual(violations(records, accepted), [], kindName);
    if (kindName === 'release') {
      const after = records.slice(records.findIndex((entry) => launches(entry, accepted)) + 1);
      assert.ok(after.some((entry) => entry.label === 'exe:rm' || entry.label === 'exe:mv'));
      for (const entry of after) assert.equal(entry.declared, false, entry.label);
    }
    const launcher =
      kindName === 'release'
        ? 'npx semantic-release'
        : `bash -eo pipefail -c "$${kinds[kindName].commandVar}"`;
    const changed = run(kindName, {
      names: 'DECLARED HEREDOC',
      slots: [values.DECLARED, values.HEREDOC],
      canaries: true,
      declared,
      run: kinds[kindName].step.run.replace(launcher, `env ${launcher}`),
    });
    assert.ok(
      violations(changed.fixture.records(), [launcherOf(kindName, changed.env)]).includes(
        'exe:env held a declared value and is not an accepted launcher'
      ),
      kindName
    );
  }
});

test('the deploy and release commands see the variables of their step plus the declared names, and no slot, name list or undeclared value', () => {
  for (const kindName of executed) {
    const base = run(kindName);
    assert.equal(base.status, 0, base.stderr);
    const result = run(kindName, {
      names: 'DECLARED SECOND',
      slots: [values.DECLARED, values.SECOND],
    });
    assert.equal(result.status, 0, result.stderr);
    const keys = (env) =>
      Object.keys(env)
        .filter((key) => !['_', 'OLDPWD'].includes(key))
        .sort();
    assert.deepEqual(
      keys(result.dump.env),
      [...keys(base.dump.env), 'DECLARED', 'SECOND'].sort(),
      kindName
    );
    delivered(result, { DECLARED: values.DECLARED, SECOND: values.SECOND });
    assert.doesNotMatch(base.stderr + result.stderr, /::(error|warning)/);
  }
});

test('names map to slots by position, any case and any white space, up to 8', () => {
  for (const kindName of executed) {
    for (const [names, given, expected] of [
      ['DECLARED', [values.DECLARED], { DECLARED: values.DECLARED }],
      ['declared', [values.DECLARED], { DECLARED: values.DECLARED }],
      [
        '  DECLARED\n\tsecond\r\n',
        [values.DECLARED, values.SECOND],
        { DECLARED: values.DECLARED, SECOND: values.SECOND },
      ],
      [
        'MULTI EQUALS SPACED HEREDOC',
        [values.MULTI, values.EQUALS, values.SPACED, values.HEREDOC],
        {
          MULTI: values.MULTI,
          EQUALS: values.EQUALS,
          SPACED: values.SPACED,
          HEREDOC: values.HEREDOC,
        },
      ],
      [
        'A1 A2 A3 A4 A5 A6 A7 A8',
        ['1', '2', '3', '4', '5', '6', '7', values.DECLARED],
        { A1: '1', A8: values.DECLARED },
      ],
      ['api_token', [values.THIRD], { API_TOKEN: values.THIRD }],
    ]) {
      const result = run(kindName, { names, slots: given });
      assert.equal(result.status, 0, `${kindName} ${JSON.stringify(names)} ${result.stderr}`);
      delivered(result, expected);
      noLeak(result);
    }
  }
});

test('an empty input runs the command with no name and no slot, and a slot with a value but no entry fails before it', () => {
  for (const kindName of executed) {
    const empty = run(kindName);
    assert.equal(empty.status, 0, empty.stderr);
    delivered(empty, {});
    assert.equal(empty.stderr, '');
    const { slotPrefix, input: name } = kinds[kindName];
    refused(
      run(kindName, { slots: [values.DECLARED] }),
      `${slotPrefix}1 has a value, but ${name} has no entry 1`
    );
    const extra = run(kindName, { names: 'DECLARED', slots: [values.DECLARED, '', values.THIRD] });
    refused(extra, `${slotPrefix}3 has a value, but ${name} has no entry 3`);
    assert.doesNotMatch(extra.stderr, new RegExp(`${slotPrefix}2`));
  }
});

test('a name with no value or an empty value warns and deploys without it, but fails a release step before its command; both name only the position and the slot', () => {
  for (const kindName of executed) {
    const { slotPrefix, input: name, title, level, without } = kinds[kindName];
    for (const [names, given, entries] of [
      ['DECLARED MISSING', [values.DECLARED], [2]],
      ['MISSING DECLARED', ['', values.DECLARED], [1]],
      ['LEFTHOOK EMPTY', ['', ''], [1, 2]],
    ]) {
      const ambient = { MISSING: 'ambient', LEFTHOOK: '0', EMPTY: 'ambient' };
      const env = Object.fromEntries(
        Object.entries(ambient).filter(([key]) => names.split(' ').includes(key))
      );
      const result = run(kindName, { names, slots: given, env });
      const lines = entries.map(
        (entry) =>
          `::${level} title=${title}::entry ${entry} of ${name} has no value in ${slotPrefix}${entry}, ${without}`
      );
      for (const line of lines)
        assert.ok(result.stderr.includes(line), `${kindName} ${names} ${result.stderr}`);
      for (const word of ['MISSING', 'LEFTHOOK', 'EMPTY'])
        assert.ok(!(result.stderr + result.stdout).includes(word), `${kindName} ${word}`);
      if (level === 'error') {
        assert.equal(result.status, 1, result.stderr);
        assert.equal(result.dump, undefined);
      } else {
        assert.equal(result.status, 0, result.stderr);
        delivered(result, names.startsWith('LEFTHOOK') ? {} : { DECLARED: values.DECLARED });
      }
      noLeak(result);
    }
  }
});

test('duplicates, own secrets, reserved and prefixed names, malformed names and more than 8 fail the deploy and release steps before their command, naming only the position unless the name is on a fixed list', () => {
  const rows = [
    ['DECLARED declared', 'entry 2 of INPUT repeats entry 1, and each entry takes its own slot'],
    ['DECLARED cloudflare_api_token', "CLOUDFLARE_API_TOKEN is one of the pipeline's own secrets"],
    ['DECLARED github_token', "GITHUB_TOKEN is one of the pipeline's own secrets"],
    [
      'DECLARED aws_bearer_token_bedrock',
      "AWS_BEARER_TOKEN_BEDROCK is one of the pipeline's own secrets",
    ],
    ['DECLARED SLICC_ISSUES_TOKEN', "SLICC_ISSUES_TOKEN is one of the pipeline's own secrets"],
    ['DECLARED deploy', 'DEPLOY is a name the step, the shell or the runner uses'],
    ['DECLARED after_release', 'AFTER_RELEASE is a name the step, the shell or the runner uses'],
    ['DECLARED REAL_NPM', 'REAL_NPM is a name the step, the shell or the runner uses'],
    ['DECLARED node_options', 'NODE_OPTIONS is a name the step, the shell or the runner uses'],
    ['DECLARED PATH', 'PATH is a name the step, the shell or the runner uses'],
    ['DECLARED BASH_ENV', 'BASH_ENV is a name the step, the shell or the runner uses'],
    [
      'DECLARED pipeline_test_secret_1',
      'entry 2 of INPUT starts with a prefix the step, the shell or the runner uses',
    ],
    [
      'DECLARED PIPELINE_DEPLOY_SECRET_2',
      'entry 2 of INPUT starts with a prefix the step, the shell or the runner uses',
    ],
    [
      'DECLARED Pipeline_Other',
      'entry 2 of INPUT starts with a prefix the step, the shell or the runner uses',
    ],
    [
      'DECLARED NPM_CONFIG_USERCONFIG',
      'entry 2 of INPUT starts with a prefix the step, the shell or the runner uses',
    ],
    [
      'DECLARED LD_PRELOAD',
      'entry 2 of INPUT starts with a prefix the step, the shell or the runner uses',
    ],
    [
      'DECLARED GITHUB_X',
      'entry 2 of INPUT starts with a prefix the step, the shell or the runner uses',
    ],
    ['DECLARED DE-CLARED', 'entry 2 of INPUT is not a secret name'],
    ['DECLARED 1DECLARED', 'entry 2 of INPUT is not a secret name'],
    ['DECLARED $(id)', 'entry 2 of INPUT is not a secret name'],
    [' \n\t', 'INPUT is set but names no secret'],
    ['A1 A2 A3 A4 A5 A6 A7 A8 A9', 'INPUT names 9 secrets, more than its 8 slots, SLOT1 to SLOT8'],
  ];
  for (const kindName of executed) {
    const { input: name, slotPrefix } = kinds[kindName];
    for (const [names, line] of rows) {
      const given = names.trim() ? [values.DECLARED, values.SECOND] : [];
      const result = run(kindName, { names, slots: given });
      refused(result, line.replaceAll('INPUT', name).replaceAll('SLOT', slotPrefix));
      for (const hidden of [
        'DE-CLARED',
        '1DECLARED',
        '$(id)',
        'Pipeline_Other',
        'PIPELINE_DEPLOY_SECRET_2',
        'LD_PRELOAD',
        'A9',
        'DECLARED',
      ])
        if (!line.startsWith(hidden))
          assert.ok(!result.stderr.includes(hidden), `${kindName} ${hidden}`);
    }
  }
});

test('the deploy job runs on pull requests only, a fork included, where the slots are empty and the deploy runs without them; a release runs on a push to main only', () => {
  const jobIf = (name) => /^ {4}if: (.+)$/m.exec(job(name))[1];
  const context = (event, ref = 'refs/heads/main') => ({
    github: { event_name: event, ref },
    inputs: { deploy: 'npm run deploy' },
    failed: false,
  });
  for (const [event, deploys, releases] of [
    ['pull_request', true, false],
    ['merge_group', false, false],
    ['push', false, true],
    ['workflow_dispatch', false, false],
  ]) {
    assert.equal(evaluate(jobIf('deploy'), context(event)), deploys, event);
    assert.equal(evaluate(jobIf('release'), context(event)), releases, event);
  }
  assert.equal(evaluate(jobIf('release'), context('push', 'refs/heads/other')), false);
  const fork = run('deploy', { names: 'DECLARED SECOND' });
  assert.equal(fork.status, 0, fork.stderr);
  delivered(fork, {});
  assert.equal(fork.stderr.split('\n').filter((line) => line.startsWith('::warning')).length, 2);
  const release = run('release', { names: 'DECLARED' });
  assert.equal(release.status, 1);
  assert.equal(release.dump, undefined);
});

test('the deploy and release steps read and write none of GITHUB_ENV, GITHUB_OUTPUT, GITHUB_STEP_SUMMARY and GITHUB_PATH: every state is left as it was, with the exit status kept', (t) => {
  for (const kindName of executed) {
    for (const [name, state] of states) {
      if (root0 && state.mode !== undefined) {
        t.diagnostic(`${name} skipped as root`);
        continue;
      }
      for (const code of [0, 6]) {
        const label = `${kindName} ${name} ${code}`;
        const result = run(kindName, {
          state,
          code,
          names: 'DECLARED',
          slots: [values.DECLARED],
          prefix: 'echo "::add-mask::masked-value" >&2; ',
        });
        assert.equal(result.status, code, `${label} ${result.stderr}`);
        for (const file of runnerFiles)
          assert.deepEqual(result.after[file], before(state), `${label} ${file}`);
        delivered(result, { DECLARED: values.DECLARED });
        noLeak(result);
      }
      const refusedRun = run(kindName, {
        state,
        names: 'DECLARED declared',
        slots: [values.DECLARED],
      });
      assert.equal(refusedRun.status, 1, `${kindName} ${name}`);
      for (const file of runnerFiles)
        assert.deepEqual(
          refusedRun.after[file],
          before(state),
          `${kindName} ${name} refused ${file}`
        );
    }
  }
});

test('the release step keeps the exit status of semantic-release, restores node_modules/.bin/npm, and after-release still skips a commit with no new tag', () => {
  for (const code of [0, 1, 7]) {
    const result = run('release', { code, names: 'DECLARED', slots: [values.DECLARED] });
    assert.equal(result.status, code, result.stderr);
    assert.equal(existsSync(join(result.work, 'node_modules', '.bin', 'npm')), false);
    noLeak(result);
  }
  const dir = scratch();
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'git'), '#!/bin/bash -p\nexit 0\n', { mode: 0o755 });
  const skipped = spawnSync(stepBash, ['-p', '-e', '-c', kinds.after.step.run], {
    env: {
      PATH: `${bin}:${process.env.PATH}`,
      AFTER_RELEASE: dump(join(dir, 'ran.json')),
      [input]: 'DECLARED',
      PIPELINE_RELEASE_SECRET_1: values.DECLARED,
    },
    encoding: 'utf8',
  });
  assert.equal(skipped.status, 0, skipped.stderr);
  assert.match(skipped.stdout, /no release on .*, so after-release doesn't run/);
  assert.equal(existsSync(join(dir, 'ran.json')), false);
});

const sinkNames = [
  'CHROME_PATH',
  'SLICC_HARNESS_EXTENSION',
  'SLICC_CDP_URL',
  'SLICC_BROWSERS_PATH',
  'SLICC_RUNNER_NAME',
  'LOCALAPPDATA',
  'PROGRAMFILES',
  'LEFTHOOK_VERBOSE',
  'DEBUG',
  'EMAIL',
  'PREFIX',
  'DESTDIR',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'GH_URL',
  'GH_PREFIX',
  'APPVEYOR',
  'BUILD_BUILDURI',
  'BITBUCKET_BUILD_NUMBER',
  'BITRISE_IO',
  'BUDDY_WORKSPACE_ID',
  'BUILDKITE',
  'CIRCLECI',
  'CIRRUS_CI',
  'CF_PAGES',
  'CODEBUILD_BUILD_ID',
  'CF_BUILD_ID',
  'CI_NAME',
  'DRONE',
];
const sinkPrefixed = [
  'GIT_AUTHOR_NAME',
  'git_author_email',
  'Git_Committer_Name',
  'GIT_COMMITTER_EMAIL',
  'GIT_TRACE',
  'GIT_CONFIG_GLOBAL',
  'XDG_CACHE_HOME',
  'xdg_config_home',
];

test('names whose value the pipeline tools, git, semantic-release, npm, the harness or the browser helper echo into a log, an error, a pushed record or an uploaded file are refused in all four slot steps, and GITLAB_TOKEN is delivered', () => {
  const reserved = /slicc_reserved=" ([^"]*) "/
    .exec(sharedBlock(kinds.deploy.step.run).block)[1]
    .split(' ');
  for (const name of sinkNames) assert.ok(reserved.includes(name), name);
  for (const name of sinkPrefixed) assert.ok(!reserved.includes(name.toUpperCase()), name);
  for (const kindName of Object.keys(kinds)) {
    const { input: name } = kinds[kindName];
    for (const sink of sinkNames) {
      const result = run(kindName, {
        names: `DECLARED ${sink.toLowerCase()}`,
        slots: [values.DECLARED, mark('sink')],
      });
      refused(
        result,
        `${sink} is a name the step, the shell or the runner uses, so ${name} can't name it`
      );
    }
    for (const sink of sinkPrefixed) {
      const result = run(kindName, {
        names: `DECLARED ${sink}`,
        slots: [values.DECLARED, mark('sink')],
      });
      refused(
        result,
        `entry 2 of ${name} starts with a prefix the step, the shell or the runner uses, so ${name} can't name it`
      );
      assert.ok(!result.stderr.toUpperCase().includes(sink.toUpperCase()), `${kindName} ${sink}`);
    }
    const token = mark('gitlab');
    const accepted = run(kindName, {
      names: 'GITLAB_TOKEN GITHUBISH_KEY XDGISH_KEY',
      slots: [token, values.SECOND, values.THIRD],
    });
    assert.equal(accepted.status, 0, `${kindName} ${accepted.stderr}`);
    assert.equal(accepted.dump.env.GITLAB_TOKEN, token, kindName);
    assert.equal(accepted.dump.env.GITHUBISH_KEY, values.SECOND, kindName);
    assert.equal(accepted.dump.env.XDGISH_KEY, values.THIRD, kindName);
    noLeak(accepted);
  }
});
