import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { evaluate, stepAnchors, steps } from './pipeline-steps.mjs';

const written = readFileSync(
  fileURLToPath(new URL('../../.github/workflows/pipeline.yml', import.meta.url)),
  'utf8'
);
const jobs = [...written.slice(written.indexOf('\njobs:\n')).matchAll(/^ {2}([a-z-]+):$/gm)].map(
  (match) => match[1]
);
const bounded = (step) => /^actions\/(checkout|setup-node)@/.test(step.uses ?? '');
const kind = (step) => /^actions\/([a-z-]+)@/.exec(step.uses)[1];
const same = (a, b) =>
  a.uses === b.uses &&
  JSON.stringify(a.with) === JSON.stringify(b.with) &&
  JSON.stringify(a.env) === JSON.stringify(b.env);

function pairs(name) {
  const all = steps(name);
  const found = [];
  for (const [i, step] of all.entries()) {
    if (!bounded(step) || !step.continueOnError) continue;
    const checkout = kind(step) === 'checkout';
    found.push({
      first: step,
      stop: checkout ? all[i + 1] : null,
      again: all[i + (checkout ? 2 : 1)],
    });
  }
  return { all, found };
}

test('every checkout and setup-node step in every job is a bounded first attempt followed by its bounded fallback, which runs only when the first did not succeed and may not fail quietly; before a checkout fallback, the timed-out attempt’s git is killed', () => {
  let counted = 0;
  for (const name of jobs) {
    const { all, found } = pairs(name);
    const uses = all.filter(bounded);
    assert.equal(uses.length, found.length * 2, `${name}: every checkout and setup-node is a pair`);
    for (const { first, stop, again } of found) {
      const label = `${name} › ${first.id}`;
      assert.ok(first.id, label);
      assert.ok(
        again && same(first, again),
        `${label}: the fallback repeats the same action and inputs`
      );
      assert.equal(again.if, `steps.${first.id}.outcome != 'success'`, label);
      assert.equal(again.continueOnError, false, `${label}: only the first attempt may fail`);
      assert.equal(again.id, undefined, label);
      const minutes = Number(first.timeoutMinutes);
      const depth = first.with['fetch-depth'] === '0';
      assert.equal(
        minutes,
        kind(first) === 'checkout' && !depth ? 1 : 2,
        `${label}: the first attempt's limit`
      );
      assert.equal(Number(again.timeoutMinutes), 5, `${label}: the fallback's limit`);
      if (kind(first) === 'checkout') {
        assert.equal(stop.name, "Stop the timed-out checkout's git", label);
        assert.equal(stop.if, again.if, `${label}: git is stopped only before a fallback`);
        assert.equal(stop.continueOnError, false, label);
        assert.equal(Number(stop.timeoutMinutes), 1, label);
        assert.match(stop.run, /readlink "\/proc\/\$pid\/cwd"/, label);
        assert.match(stop.run, /^left \| xargs -r kill -KILL 2> \/dev\/null \|\| true$/m, label);
        assert.match(stop.run, /\[ -z "\$\(left\)" \] && exit 0/, label);
        assert.equal(
          stop.env.ROOT,
          first.with.path
            ? `\${{ github.workspace }}/${first.with.path}`
            : '${{ github.workspace }}',
          `${label}: only git working in this checkout's path is stopped`
        );
      }
      counted += 1;
    }
  }
  assert.ok(counted >= 25, `${counted} bounded pairs`);
});

test('the fallback runs when the first attempt failed or timed out, not when it succeeded or the job already failed', () => {
  const { found } = pairs('test');
  for (const { first, stop, again } of found) {
    for (const step of stop ? [stop] : [])
      assert.equal(
        evaluate(step.if, { steps: { [first.id]: { outcome: 'success' } }, failed: false }),
        false
      );
    const run = (outcome, failed = false) =>
      evaluate(again.if, { steps: { [first.id]: { outcome } }, failed });
    assert.equal(run('failure'), true);
    assert.equal(run('cancelled'), true);
    assert.equal(run('success'), false);
    assert.equal(run('failure', true), false);
  }
});

test('each checkout and setup-node variant is written once, as a pair of step anchors, and every other job aliases it', () => {
  const variants = new Set();
  for (const name of jobs)
    for (const step of steps(name).filter(bounded))
      variants.add(JSON.stringify([step.uses, step.with, step.env, step.continueOnError]));
  const lines = written.match(/^ {8}uses: actions\/(checkout|setup-node)@.*$/gm);
  assert.equal(lines.length, variants.size);
  assert.equal(written.split('- &stop-git\n').length - 1, 1);
  for (const name of ['checkout', 'checkout-uncredentialed', 'node', 'node-npm']) {
    assert.ok(stepAnchors[name], `&${name}`);
    assert.ok(stepAnchors[`${name}-again`], `&${name}-again`);
    assert.equal(written.split(`- &${name}\n`).length - 1, 1, `&${name} is defined once`);
    assert.ok(written.split(`- *${name}\n`).length - 1 >= 1, `*${name} is used`);
  }
});

test('setup-node with the npm cache and every cache restore give up on a stalled download segment after 1 min, before the step’s own limit', () => {
  let counted = 0;
  for (const name of jobs)
    for (const step of steps(name)) {
      const restores =
        step.uses?.startsWith('actions/cache/restore@') ||
        (step.uses?.startsWith('actions/setup-node@') && step.with.cache === 'npm');
      if (!restores) continue;
      assert.equal(
        step.env.SEGMENT_DOWNLOAD_TIMEOUT_MINS,
        '1',
        `${name} › ${step.id ?? step.uses}`
      );
      counted += 1;
    }
  assert.ok(counted >= 15, `${counted} restoring steps`);
});
