import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { evaluate, job, steps } from './pipeline-steps.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));
const text = readFileSync(join(root, '.github/workflows/pipeline.yml'), 'utf8');
const readme = readFileSync(join(root, 'README.md'), 'utf8');
const dirs = [];
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const input = (name) =>
  new RegExp(`\\n {6}${name}:\\n {8}type: (\\w+)\\n {8}default: (.+)\\n`).exec(text)?.slice(1);
const context = (event, mode, extra = {}) => ({
  github: { event_name: event, ref: 'refs/heads/main', run_attempt: '1', ...extra },
  inputs: { 'test-model': mode },
  steps: {},
  failed: false,
});
const jobIf = (name) => /\n {4}if: (.+)\n/.exec(job(name))[1];

test('the test model inputs default to building the model only, a 10% sample, a 30-day window and two hours of CI per catch', () => {
  assert.deepEqual(input('test-model'), ['string', 'build']);
  assert.deepEqual(input('test-model-sample'), ['number', '0.1']);
  assert.deepEqual(input('test-model-window'), ['number', '30']);
  assert.deepEqual(input('test-model-value'), ['number', '7200']);
  assert.deepEqual(input('test-model-always'), ['string', "''"]);
  assert.match(
    text,
    /\n {6}test-model-full:\n {8}type: string\n {8}default: \|\n {10}\*\*\/package\.json\n {10}\*\*\/package-lock\.json\n {10}\*\*\/npm-shrinkwrap\.json\n {10}\*\*\/pnpm-lock\.yaml\n {10}\*\*\/yarn\.lock\n {10}\*\*\/go\.mod\n {10}\*\*\/go\.sum\n {10}\*\*\/Cargo\.lock\n/
  );
  for (const name of [
    'test-model',
    'test-model-sample',
    'test-model-window',
    'test-model-value',
    'test-model-always',
    'test-model-full',
  ])
    assert.match(readme, new RegExp(`\\| \`${name}\` \\|`), name);
});

test('plan picks the tests before it splits them, on pull requests and in the merge queue, and hands the pick on as an artifact', () => {
  const plan = steps('plan');
  const at = (marker) => plan.findIndex((step) => step.raw.includes(marker));
  const fetch = plan[at('name: slicc-model')];
  const pick = plan[at('id: pick')];
  const upload = plan[at('name: test-pick')];
  assert.ok(at('id: shards') < at('name: slicc-model'));
  assert.ok(at('name: slicc-model') < at('id: pick'));
  assert.ok(at('id: pick') < at('name: test-pick'));
  assert.ok(at('name: test-pick') < at('id: split'));
  for (const step of [fetch, pick]) {
    assert.ok(step.continueOnError);
    for (const event of ['pull_request', 'merge_group'])
      assert.equal(evaluate(step.if, context(event, 'build')), true, event);
    assert.equal(evaluate(step.if, context('push', 'prune')), false);
    assert.equal(evaluate(step.if, context('pull_request', 'off')), false);
  }
  assert.match(fetch.run, /raw\.githubusercontent\.com\/\$source\/bin\/slicc-model\.mjs/);
  assert.equal(pick.run, 'node "$RUNNER_TEMP/slicc-model.mjs" select');
  assert.equal(pick.env.SHA, '${{ github.event.pull_request.head.sha || github.sha }}');
  assert.equal(pick.env.OUT, '${{ runner.temp }}/pick');
  assert.equal(pick.env.ALWAYS, '${{ inputs.test-model-always }}');
  assert.equal(pick.env.FULL, '${{ inputs.test-model-full }}');
  assert.equal(
    pick.env.STRICT,
    undefined,
    'strict-tests no longer keeps a test from being skipped'
  );
  assert.equal(upload.if, "steps.pick.outcome == 'success'");
  assert.equal(upload.with.path, '${{ runner.temp }}/pick/pick.json');
  assert.equal(plan[at('id: split')].env.PICK, '${{ runner.temp }}/pick/pick.json');
});

test('the shards apply the pick only on pull requests in select or prune mode, and the merge queue always runs every test', () => {
  const shard = steps('test');
  const download = shard.find((step) => step.raw.includes('name: test-pick'));
  const runs = shard.filter((step) => step.name === 'Integration tests');
  assert.equal(runs.length, 2);
  for (const [event, mode, expected] of [
    ['pull_request', 'select', true],
    ['pull_request', 'prune', true],
    ['pull_request', 'build', false],
    ['merge_group', 'prune', false],
  ]) {
    assert.equal(evaluate(download.if, context(event, mode)), expected, `${event} ${mode}`);
    for (const step of runs) {
      const [, when, path] = /^\$\{\{ (.+) && format\('(.+)', runner\.temp\) \|\| '' \}\}$/.exec(
        step.env.SLICC_TEST_PICK
      );
      assert.equal(path, '{0}/pick/pick.json');
      assert.equal(evaluate(`\${{ ${when} }}`, context(event, mode)), expected, `${event} ${mode}`);
    }
  }
  for (const step of runs)
    assert.match(step.run, /\[ -s "\$\{SLICC_TEST_PICK:-\}" \] \|\| unset SLICC_TEST_PICK\n/);
  assert.match(
    readFileSync(join(root, 'harness/shard.cjs'), 'utf8'),
    /env\.SLICC_TEST_PICK \? ` --require \$\{join\(__dirname, 'pick\.cjs'\)\}`/
  );
});

test('on a re-run, failed jobs only included, the shards skip no test for the model, whatever harness the caller installed', () => {
  const shard = steps('test');
  const download = shard.find((step) => step.raw.includes('name: test-pick'));
  const runs = shard.filter((step) => step.name === 'Integration tests');
  for (const [event, mode, attempt, expected] of [
    ['pull_request', 'select', '1', true],
    ['pull_request', 'select', '2', false],
    ['pull_request', 'prune', '3', false],
    ['merge_group', 'select', '2', false],
  ]) {
    const at = context(event, mode, { run_attempt: attempt });
    assert.equal(evaluate(download.if, at), expected, `${event} ${mode} ${attempt}`);
    for (const step of runs) {
      const [, when] = /^\$\{\{ (.+) && format\('.+', runner\.temp\) \|\| '' \}\}$/.exec(
        step.env.SLICC_TEST_PICK
      );
      assert.equal(evaluate(`\${{ ${when} }}`, at), expected, `${event} ${mode} ${attempt}`);
    }
  }
  const unset = runs[0].run.indexOf('[ -s "${SLICC_TEST_PICK:-}" ] || unset SLICC_TEST_PICK');
  assert.ok(unset > 0 && unset < runs[0].run.indexOf('export SLICC_TEST_FILES'));
  assert.equal(
    steps('plan').find((step) => step.id === 'split').env.ATTEMPT,
    '${{ github.run_attempt }}'
  );
  assert.match(
    readme,
    /A re-run \(a run attempt above 1, "Re-run failed jobs" included, [^.]*\) skips no test in the shards it runs/
  );
  assert.match(readme, /keeps its tests order-independent/);
  assert.doesNotMatch(readme, /rerun of a commit draws the same tests/);
});

test('integration keeps the pick and the retry reports in the timings the model learns from', () => {
  const integration = steps('integration');
  const download = integration.find((step) => step.raw.includes('name: test-pick'));
  assert.equal(download.with.path, 'junit/pick');
  assert.ok(download.continueOnError);
  const upload = integration.find((step) => step.raw.includes('name: timings'));
  assert.match(
    upload.raw,
    /path: \|\n {12}junit\/\*\*\/\*\.times\n {12}junit\/\*\*\/\*\.xml\n {12}junit\/pick\/pick\.json\n/
  );
  assert.doesNotMatch(upload.raw, /retry\.xml/);
  assert.ok(integration.indexOf(download) < integration.indexOf(upload));
});

function verdictRun(xml, pick, env = {}, status = 0) {
  const verdict = steps('integration').find((step) => step.run?.includes('integration: FAIL'));
  const dir = mkdtempSync(join(tmpdir(), 'slicc-verdict-'));
  dirs.push(dir);
  mkdirSync(join(dir, 'junit/junit-0'), { recursive: true });
  mkdirSync(join(dir, 'junit/pick'), { recursive: true });
  writeFileSync(join(dir, 'junit/junit-0/0.xml'), `<testsuites>${xml}</testsuites>`);
  writeFileSync(join(dir, 'junit/junit-0/0-1.files'), 'a.test.mjs\n');
  writeFileSync(join(dir, 'junit/pick/pick.json'), JSON.stringify(pick));
  const result = spawnSync('bash', ['-c', verdict.run], {
    cwd: dir,
    encoding: 'utf8',
    env: {
      ...process.env,
      LINT: 'success',
      RESULT: 'success',
      WINDOWS: 'off',
      REQUIRE: 'true',
      FILES: JSON.stringify(['a.test.mjs']),
      VERDICT: '',
      ATTEMPT: '1',
      ...env,
    },
  });
  assert.equal(result.status, status, result.stdout + result.stderr);
  return result.stdout;
}

const ran = '<testcase name="a" file="/w/a.test.mjs"/>';
const own =
  '<testcase name="b" file="/w/a.test.mjs"><skipped type="skipped" message="no suite"/></testcase>';
const modelled =
  '<testcase name="c" file="/w/a.test.mjs"><skipped type="skipped" message="slicc-model: no real failure in 30 days and not sampled for abc"/></testcase>';

test('the integration verdict counts the tests the shards really skipped for the model, next to what it picked', () => {
  const out = verdictRun(ran + own + modelled, { skipped: 12, tests: 40, drop: ['x', 'y'] });
  assert.match(
    out,
    /integration: PASS 1 tests \(2 skipped\) in 1 JUnit reports, 1 of 1 test-glob files on exactly one shard, the test model skipped 1 tests and left out 2 files \(it picked 12 of 40 known tests to skip\)\n/
  );
  assert.doesNotMatch(out, /::warning/);
});

test('when the shards skipped none of what the model picked, the verdict warns that the harness is too old', () => {
  const out = verdictRun(ran + own, { skipped: 12, tests: 40, drop: [] });
  assert.match(
    out,
    /::warning title=Test model::the shards skipped none of the 12 tests the model picked: update the @ai-ecoverse\/slicc-shared-web devDependency to 3\.2\.0 or later, whose harness applies the pick\n/
  );
  assert.match(
    out,
    /the test model skipped 0 tests and left out 0 files \(it picked 12 of 40 known tests to skip\)\n/
  );
  assert.doesNotMatch(verdictRun(ran + own, {}), /test model|::warning/);
});

test('on a re-run the verdict does not blame the harness for shards that skipped nothing', () => {
  const out = verdictRun(ran + own, { skipped: 12, tests: 40, drop: [] }, { ATTEMPT: '2' });
  assert.doesNotMatch(out, /::warning/);
  assert.match(
    out,
    /integration: PASS .*, the test model skipped 0 tests and left out 0 files \(it picked 12 of 40 known tests to skip\)\n/
  );
});

const failing =
  '<testcase name="d" file="/w/a.test.mjs"><failure type="testCodeFailure" message="ENOENT"/></testcase>';

test('a file that fails with tests skipped by the model is named, with the count and what a re-run does', () => {
  const pick = { skipped: 12, tests: 40, drop: [] };
  const out = verdictRun(ran + modelled + modelled + failing, pick, {}, 1);
  assert.match(
    out,
    /::warning title=Test model::a\.test\.mjs failed with 2 of its tests skipped by the test model: a re-run runs the whole file, and if it passes then, the file likely depends on a skipped test\n/
  );
  assert.match(out, /integration: FAIL 1 of 2 tests failed/);
  assert.doesNotMatch(
    verdictRun(ran + own + failing, pick, {}, 1),
    /::warning title=Test model::a\.test/
  );
  assert.doesNotMatch(verdictRun(ran + modelled, pick), /::warning/);
});

test('the model job runs on pushes to main one at a time and in the merge queue each on its own, prunes only on main, and uploads the model only when it built one', () => {
  const body = job('model');
  assert.equal(evaluate(jobIf('model'), context('push', 'build')), true);
  assert.equal(evaluate(jobIf('model'), context('push', 'off')), false);
  assert.equal(
    evaluate(jobIf('model'), context('push', 'build', { ref: 'refs/heads/other' })),
    false
  );
  assert.equal(evaluate(jobIf('model'), context('merge_group', 'prune')), true);
  assert.equal(evaluate(jobIf('model'), context('merge_group', 'off')), false);
  assert.equal(evaluate(jobIf('model'), context('pull_request', 'prune')), false);
  const mode = steps('model').find((step) => step.id === 'build').env.MODE;
  for (const [event, given, expected] of [
    ['push', 'prune', 'prune'],
    ['push', 'select', 'select'],
    ['push', 'build', 'build'],
    ['merge_group', 'prune', 'select'],
    ['merge_group', 'select', 'select'],
    ['merge_group', 'build', 'build'],
  ])
    assert.equal(evaluate(mode, context(event, given)), expected, `${event} ${given}`);
  assert.match(body, /\n {4}continue-on-error: true\n/);
  const [, group] = /\n {4}concurrency:\n {6}group: (.+)\n {6}cancel-in-progress: false\n/.exec(
    body
  );
  const name = (event, id) =>
    group.replace(/\$\{\{.*?\}\}/g, (part) =>
      evaluate(part, context(event, 'build', { repository: 'o/r', run_id: id }))
    );
  assert.equal(name('push', '1'), 'test-model-o/r');
  for (const event of ['push', 'workflow_dispatch', 'pull_request'])
    assert.equal(name(event, '2'), 'test-model-o/r', event);
  assert.notEqual(name('merge_group', '1'), name('merge_group', '2'));
  for (const id of ['1', '2']) assert.notEqual(name('merge_group', id), name('push', id), id);
  assert.match(
    body,
    /\n {4}permissions:\n {6}contents: write\n {6}pull-requests: write\n {6}actions: read\n/
  );
  const model = steps('model');
  const build = model.find((step) => step.id === 'build');
  assert.equal(build.run, 'node "$RUNNER_TEMP/slicc-model.mjs" build');
  assert.equal(build.env.QUIET, '${{ inputs.flaky-quiet-branches }}');
  assert.equal(build.env.STRICT, '${{ inputs.strict-tests }}');
  assert.equal(build.env.ALWAYS, '${{ inputs.test-model-always }}');
  assert.equal(build.env.TIMEOUT, '${{ inputs.timeout-minutes }}');
  const upload = model.find((step) => step.uses?.startsWith('actions/upload-artifact@'));
  assert.equal(upload.if, "steps.build.outputs.upload == 'true'");
  assert.equal(upload.with.name, 'test-model');
  assert.equal(upload.with['retention-days'], '30');
  assert.ok(
    !model.some((step) => /npm (ci|install|test)|inputs\.(test|lint) \}\}/.test(step.raw)),
    'the model job runs no repo code'
  );
});
