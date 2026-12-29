import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { evaluate, job, steps } from './pipeline-steps.mjs';

const dirs = [];
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function scratch() {
  const dir = mkdtempSync(join(tmpdir(), 'slicc-without-npm-'));
  dirs.push(dir);
  return dir;
}

const named = (name, step) => {
  const found = steps(name).find((entry) => entry.name === step || entry.id === step);
  assert.ok(found, `${name} › ${step}`);
  return found;
};

function run(script, env, cwd = scratch()) {
  const output = join(cwd, 'output');
  writeFileSync(output, '');
  const result = spawnSync('bash', ['-eo', 'pipefail', '-c', script], {
    cwd,
    encoding: 'utf8',
    env: { PATH: process.env.PATH, HOME: process.env.HOME, GITHUB_OUTPUT: output, ...env },
  });
  return { ...result, cwd, output: readFileSync(output, 'utf8') };
}

test('every job that installs runs the install input, and none runs npm ci by itself', () => {
  for (const name of ['lint', 'deploy', 'test', 'windows', 'reviewer', 'release'])
    assert.equal(named(name, 'Install').env.INSTALL, '${{ inputs.install }}', name);
  assert.equal(named('downloads', 'browser-install').env.INSTALL, '${{ inputs.install }}');
  for (const name of ['lint', 'deploy', 'test', 'windows', 'reviewer', 'release', 'downloads'])
    for (const step of steps(name)) assert.doesNotMatch(step.run ?? '', /^ *npm ci\b/m, name);
});

test('the install command runs as it is written, may be empty, and fails the step when it fails', () => {
  const { run: script } = named('lint', 'Install');
  const made = run(script, { INSTALL: 'echo one > a && echo two > b' });
  assert.equal(made.status, 0, made.stderr);
  assert.ok(existsSync(join(made.cwd, 'a')) && existsSync(join(made.cwd, 'b')));
  assert.equal(run(script, { INSTALL: '' }).status, 0);
  assert.notEqual(run(script, { INSTALL: 'false | true' }).status, 0);
});

test('the npm cache is used only with npm ci, since setup-node fails without a lockfile of npm', () => {
  let checked = 0;
  for (const name of ['lint', 'deploy', 'test', 'windows', 'release'])
    for (const step of steps(name).filter((entry) => entry.with.cache)) {
      assert.equal(
        step.with.cache,
        "${{ startsWith(inputs.install, 'npm ci') && 'npm' || '' }}",
        name
      );
      checked += 1;
    }
  assert.equal(checked, 10);
});

test('the base gets the install command too, and with npm ci only if it has a lockfile', () => {
  const { run: script } = named('reviewer', 'Install');
  const installs = (install, lock) => {
    const cwd = scratch();
    const temp = scratch();
    const bin = scratch();
    mkdirSync(join(cwd, 'base'));
    if (lock) writeFileSync(join(cwd, 'base/package-lock.json'), '{}');
    writeFileSync(join(bin, 'npm'), '#!/bin/sh\necho "$*" > installed\n', { mode: 0o755 });
    const result = run(
      script,
      { INSTALL: install, RUNNER_TEMP: temp, PATH: `${bin}:${process.env.PATH}` },
      cwd
    );
    assert.equal(result.status, 0, result.stderr);
    return [existsSync(join(cwd, 'installed')), existsSync(join(temp, 'base/installed'))];
  };
  assert.deepEqual(installs('npm ci', true), [true, true]);
  assert.deepEqual(installs('npm ci', false), [true, false]);
  assert.deepEqual(installs('touch installed', false), [true, true]);
  assert.deepEqual(installs('', false), [false, false]);
});

test('an empty test input leaves a shard that installs nothing and passes', () => {
  const idle = { inputs: { test: '', 'test-secrets': '' }, github: { event_name: 'pull_request' } };
  const shard = steps('test').filter((step) =>
    ['Install', 'Chrome', 'Integration tests'].includes(step.name)
  );
  assert.equal(shard.length, 4);
  for (const step of shard) assert.equal(evaluate(step.if, idle), false, step.name);
  assert.equal(
    evaluate(named('test', 'browser').if, {
      ...idle,
      needs: { plan: { outputs: { chrome: '159.0.8154.1' } } },
    }),
    false
  );
});

const choose = named('plan', 'reviewers');

test('plan names the reviewers in one order, and fails on none or an unknown one', () => {
  assert.equal(choose.env.REVIEWERS, '${{ inputs.reviewers }}');
  for (const [wanted, reviewers] of [
    ['claude, codex', ['claude', 'codex']],
    ['codex\nclaude\nclaude', ['claude', 'codex']],
    ['claude', ['claude']],
    [' codex ', ['codex']],
  ]) {
    const result = run(choose.run, { REVIEWERS: wanted });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(result.output, `reviewers=${JSON.stringify(reviewers)}\n`, wanted);
  }
  for (const wanted of ['', ' , ', 'claude, gemini', 'Claude']) {
    const result = run(choose.run, { REVIEWERS: wanted });
    assert.equal(result.status, 1, wanted);
    assert.match(result.stdout, /^::error title=reviewers::/);
    assert.equal(result.output, '');
  }
});

test('only the named reviewers run, post and are carried', () => {
  assert.match(
    job('reviewer'),
    /\n {8}agent: \$\{\{ fromJSON\(needs\.plan\.outputs\.reviewers\) \}\}\n/
  );
  for (const name of ['post', 'carry'])
    assert.ok(
      steps(name).some(
        (step) =>
          step.env.REVIEWERS === '${{ needs.plan.outputs.reviewers }}' &&
          step.run.includes('for (const agent of JSON.parse(REVIEWERS))')
      ),
      name
    );
  for (const name of ['post', 'review'])
    for (const agent of ['claude', 'codex']) {
      const step = steps(name).find((entry) => entry.with.name === `findings-${agent}`);
      assert.ok(step.if.endsWith(`contains(needs.plan.outputs.reviewers, '${agent}')`), name);
    }
});

test('the gate asks for the approval of each named reviewer, and never passes without one', () => {
  const gate = steps('review').find((step) => step.id === 'verdict');
  const verdict = (reviewers, findings) => {
    const cwd = scratch();
    for (const [agent, given] of Object.entries(findings)) {
      mkdirSync(join(cwd, `findings/findings-${agent}`), { recursive: true });
      writeFileSync(
        join(cwd, `findings/findings-${agent}/findings.json`),
        JSON.stringify({ verdict: given })
      );
    }
    return run(
      gate.run,
      {
        EVENT: 'pull_request',
        REVIEW: 'true',
        BEDROCK: 'true',
        FORK: 'false',
        LINT: 'success',
        INTEGRATION: 'success',
        REVIEWERS: reviewers,
      },
      cwd
    );
  };
  const alone = verdict('["claude"]', { claude: 'approved' });
  assert.equal(alone.status, 0, alone.stdout);
  assert.equal(alone.stdout, 'claude: approved\n');
  assert.equal(alone.output, 'approved=true\n');
  assert.equal(verdict('["claude"]', { claude: 'denied' }).status, 1);
  assert.equal(verdict('["claude"]', { codex: 'approved' }).status, 1);
  assert.equal(verdict('["claude","codex"]', { claude: 'approved' }).status, 1);
  for (const none of ['', '[]', 'null']) {
    const result = verdict(none, { claude: 'approved', codex: 'approved' });
    assert.notEqual(result.status, 0, none);
    assert.equal(result.output, '', none);
  }
});

function prompt(env) {
  const temp = scratch();
  const result = run(named('reviewer', 'Prompt').run, {
    RUNNER_TEMP: temp,
    DISPLAY: ':99',
    REPO: 'o/r',
    PR: '7',
    STAGING_URL: '',
    EXTRA: 'Look closely.',
    SHOTS: '30',
    ARTIFACTS: '',
    INSTALL: 'npm ci',
    BROWSERS: 'true',
    ...env,
  });
  assert.equal(result.status, 0, result.stderr);
  return readFileSync(join(temp, 'review/prompt.txt'), 'utf8').replaceAll(temp, 'TEMP');
}

test('the prompt tells of browsers and dependencies only where there are any', () => {
  const usual = prompt({});
  assert.match(usual, /head, dependencies installed, with full history/);
  assert.match(usual, /dependencies installed if it has a package-lock\.json; without one its/);
  assert.match(
    usual,
    /^- TEMP\/review\/browsers\.json: four running .* display :99, .*repository's/m
  );
  const bare = prompt({ INSTALL: '', BROWSERS: 'false' });
  assert.match(bare, /head, dependencies not installed, with full history/);
  assert.match(bare, /to compare with, dependencies not installed\.$/m);
  assert.doesNotMatch(bare, /browser|Chrome/i);
  const other = prompt({ INSTALL: 'npx --yes pnpm@12.30.1 install' });
  assert.match(other, /head, set up with: npx --yes pnpm@12\.30\.1 install, with full history/);
  const quick = prompt({ BROWSERS: 'false' });
  assert.match(quick, /dependencies installed if it has a package-lock\.json\.$/m);
  assert.doesNotMatch(quick, /browsers/);
});

test('without review-browsers the reviewer starts and restores none', () => {
  const off = {
    inputs: { 'review-browsers': false },
    needs: { plan: { outputs: { chrome: '159.0.8154.1' } } },
  };
  assert.equal(named('reviewer', 'Four browsers').if, 'inputs.review-browsers');
  assert.ok(!evaluate(named('reviewer', 'browser').if, off));
});
