import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../..', import.meta.url));
const workflows = ['pipeline.yml']
  .map((name) => `.github/workflows/${name}`)
  .filter((path) => existsSync(`${root}/${path}`));

function releaseConcurrency(path) {
  const lines = readFileSync(`${root}/${path}`, 'utf8').split('\n');
  const blocks = [];
  lines.forEach((line, i) => {
    const group = /^\s*group:\s*(.+?)\s*$/.exec(line);
    if (group && /^\s*concurrency:\s*$/.test(lines[i - 1] ?? '') && /release/.test(group[1])) {
      const cancel = /^\s*cancel-in-progress:\s*(\S+)\s*$/.exec(lines[i + 1] ?? '');
      blocks.push({ group: group[1], cancel: cancel?.[1] });
    }
  });
  return blocks;
}

function render(group, ref) {
  const context = {
    'github.ref': `refs/heads/${ref}`,
    'github.ref_name': ref,
    'github.repository': 'ai-ecoverse/consumer',
  };
  return group.replace(/\$\{\{\s*([^}]+?)\s*\}\}/g, (_, expr) => {
    assert.ok(context[expr], `unexpected expression ${expr} in ${group}`);
    return context[expr];
  });
}

test('the pipeline is the release workflow', () => {
  assert.deepEqual(workflows, ['.github/workflows/pipeline.yml']);
  for (const path of workflows) assert.ok(releaseConcurrency(path).length > 0, path);
});

test('release concurrency groups are per branch so main and 1.x never cancel each other', () => {
  for (const path of workflows) {
    for (const { group } of releaseConcurrency(path)) {
      assert.notEqual(render(group, 'main'), render(group, '1.x'), `${path}: ${group}`);
    }
  }
});

test('a release in progress is never cancelled', () => {
  for (const path of workflows) {
    for (const { group, cancel } of releaseConcurrency(path)) {
      assert.equal(cancel, 'false', `${path}: ${group}`);
    }
  }
});

function callerConcurrency(text) {
  if (!/uses:\s*\S*\.github\/workflows\/pipeline\.yml/.test(text)) return [];
  const match = /^concurrency:\n {2}group:\s*(.+?)\s*\n {2}cancel-in-progress:\s*(.+?)\s*$/m.exec(
    text
  );
  return [match ? { group: match[1], cancel: match[2] } : { group: undefined, cancel: 'false' }];
}

function callerCancel(text) {
  return callerConcurrency(text).map(({ cancel }) => cancel);
}

function cancelsOn(cancel, event) {
  if (cancel === 'true' || cancel === 'false') return cancel === 'true';
  const expr = /^\$\{\{\s*github\.event_name\s*==\s*'([a-z_]+)'\s*\}\}$/.exec(cancel);
  assert.ok(expr, `unexpected cancel-in-progress ${cancel}`);
  return expr[1] === event;
}

function callers() {
  const ci = readFileSync(`${root}/.github/workflows/ci.yml`, 'utf8');
  const readme = readFileSync(`${root}/README.md`, 'utf8');
  const snippets = [...readme.matchAll(/```yaml\n([\s\S]*?)```/g)].map((m) => m[1]);
  return [ci, ...snippets];
}

test('a pipeline.yml caller never cancels a push to main, only superseded pull requests', () => {
  const cancels = callers().flatMap(callerCancel);
  assert.ok(cancels.length >= 2, String(cancels.length));
  for (const cancel of cancels) {
    assert.equal(cancelsOn(cancel, 'push'), false, cancel);
    assert.equal(cancelsOn(cancel, 'merge_group'), false, cancel);
    assert.equal(cancelsOn(cancel, 'pull_request'), true, cancel);
  }
});

function run(event_name, ref, { number = '', head_ref = '', run_id }) {
  return {
    'github.event_name': event_name,
    'github.ref': ref,
    'github.ref_name': ref.replace(/^refs\/(heads|tags)\//, ''),
    'github.head_ref': head_ref,
    'github.event.pull_request.number': number,
    'github.run_id': run_id,
    'github.workflow': 'CI',
  };
}

const runs = {
  push: run('push', 'refs/heads/main', { run_id: 101 }),
  pr: run('pull_request', 'refs/pull/135/merge', {
    number: 135,
    head_ref: 'renovate/kernel-and-pnpm',
    run_id: 102,
  }),
  superseded: run('pull_request', 'refs/pull/135/merge', {
    number: 135,
    head_ref: 'renovate/kernel-and-pnpm',
    run_id: 103,
  }),
  other: run('pull_request', 'refs/pull/136/merge', {
    number: 136,
    head_ref: 'feature',
    run_id: 104,
  }),
  merged: run('pull_request', 'refs/heads/main', {
    number: 134,
    head_ref: 'renovate/kernel-and-pnpm',
    run_id: 105,
  }),
  queue: run(
    'merge_group',
    'refs/heads/gh-readonly-queue/main/pr-135-f98d1f4f22eddacfe544b31130d0fe17b6bd57e4',
    {
      run_id: 106,
    }
  ),
};

function evaluate(expr, context) {
  const operands = expr.split('||').map((operand) => operand.trim());
  const values = operands.map((operand) => {
    const literal = /^'([^']*)'$/.exec(operand);
    if (literal) return literal[1];
    assert.ok(Object.hasOwn(context, operand), `unexpected expression ${operand}`);
    return context[operand];
  });
  return values.find(Boolean) ?? values.at(-1);
}

function renderGroup(group, context) {
  return group
    .replace(/\$\{\{\s*([^}]+?)\s*\}\}/g, (_, expr) => String(evaluate(expr, context)))
    .toLowerCase();
}

test('a pipeline.yml caller groups pull_request runs by number, so a merged pull request on refs/heads/main never joins a push to main', () => {
  const blocks = callers().flatMap(callerConcurrency);
  assert.ok(blocks.length >= 2, String(blocks.length));
  for (const { group, cancel } of blocks) {
    assert.ok(group, 'a pipeline.yml caller has a workflow-level concurrency group');
    const rendered = Object.fromEntries(
      Object.entries(runs).map(([name, context]) => [name, renderGroup(group, context)])
    );
    const shown = JSON.stringify(rendered);
    for (const name of ['pr', 'superseded', 'other', 'merged', 'queue']) {
      assert.notEqual(
        rendered[name],
        rendered.push,
        `${group}: ${name} shares the push to main's group ${shown}`
      );
    }
    assert.equal(
      rendered.superseded,
      rendered.pr,
      `${group}: a pull request's runs share one group ${shown}`
    );
    assert.equal(cancelsOn(cancel, 'pull_request'), true, cancel);
    assert.notEqual(
      rendered.other,
      rendered.pr,
      `${group}: two pull requests share a group ${shown}`
    );
    assert.notEqual(
      rendered.queue,
      rendered.pr,
      `${group}: the merge queue shares the pull request's group ${shown}`
    );
  }
});
