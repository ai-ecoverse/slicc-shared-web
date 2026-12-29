import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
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

const scratch = () => {
  const dir = mkdtempSync(join(tmpdir(), 'slicc-review-unchanged-'));
  dirs.push(dir);
  return dir;
};

const unchanged = steps('plan').find((entry) => entry.id === 'unchanged');
const carry = steps('carry').find((entry) => entry.run);
const final = steps('review').find((entry) => entry.id === 'verdict');
const saves = steps('review').filter((entry) =>
  entry.if?.includes('steps.verdict.outputs.approved')
);
const BASE = 'b'.repeat(40);
const HEAD = 'c'.repeat(40);
const APPROVED = 'a'.repeat(40);
const jobContext = JSON.stringify({
  workflow_sha: 'f'.repeat(40),
  workflow_repository: 'o/shared',
  workflow_file_path: '.github/workflows/pipeline.yml',
});

async function github(t, routes) {
  const requests = [];
  const server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    const url = new URL(request.url, 'http://localhost');
    requests.push({
      method: request.method,
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      body: body ? JSON.parse(body) : undefined,
    });
    const route = routes[`${request.method} ${url.pathname}`];
    const [status, answer] = route ? route(url) : [200, {}];
    response.writeHead(status, {
      'content-type': typeof answer === 'string' ? 'text/plain' : 'application/json',
    });
    response.end(typeof answer === 'string' ? answer : JSON.stringify(answer));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  return { api: `http://127.0.0.1:${server.address().port}`, requests };
}

const run = (script, env, files = {}) =>
  new Promise((resolve) => {
    const dir = scratch();
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(join(dir, path, '..'), { recursive: true });
      writeFileSync(join(dir, path), content);
    }
    const output = join(dir, 'output');
    writeFileSync(output, '');
    const child = spawn('bash', ['-eo', 'pipefail', '-c', script], {
      cwd: dir,
      env: { PATH: process.env.PATH, GITHUB_OUTPUT: output, GITHUB_REPOSITORY: 'o/r', ...env },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('close', (status) => {
      const outputs = Object.fromEntries(
        readFileSync(output, 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)])
      );
      resolve({ status, stdout, stderr, outputs });
    });
  });

const fileDiff = (name, index, line) =>
  `diff --git a/${name} b/${name}\nindex ${index}\n--- a/${name}\n+++ b/${name}\n@@ -1,3 +1,3 @@\n one\n-two\n+${line}\n three\n`;
const binary = (index) =>
  `diff --git a/logo.png b/logo.png\nindex ${index} 100644\nBinary files a/logo.png and b/logo.png differ\n`;

async function plan(t, { diff, artifacts = [], status = 200, env = {}, files = {} }) {
  const { api, requests } = await github(t, {
    [`GET /repos/o/r/compare/${BASE}...${HEAD}`]: () => [status, diff],
    'GET /repos/o/r/actions/artifacts': () => [200, { artifacts }],
  });
  const result = await run(
    unchanged.run,
    {
      GITHUB_API_URL: api,
      GH_TOKEN: 't',
      BASE,
      HEAD,
      PR: '7',
      REPO_ID: '42',
      JOB: jobContext,
      INPUTS: '{"review-prompt":""}',
      ...env,
    },
    files
  );
  assert.equal(result.status, 0, result.stderr);
  return { ...result, requests };
}

const approval = (overrides = {}) => ({
  expired: false,
  workflow_run: { head_repository_id: 42, head_sha: APPROVED, ...overrides },
});

test('review-unchanged is a boolean input that defaults to false, and plan looks up an approval only on a first, reviewed attempt', () => {
  assert.match(text, /\n {6}review-unchanged:\n {8}type: boolean\n {8}default: false\n/);
  assert.equal(
    unchanged.if,
    "steps.review.outputs.review == 'true' && !inputs.review-unchanged && github.run_attempt == 1"
  );
  assert.equal(unchanged.continueOnError, true);
  assert.equal(unchanged.env.GH_TOKEN, '${{ github.token }}');
  assert.equal(unchanged.env.JOB, '${{ toJSON(job) }}');
  assert.equal(unchanged.env.INPUTS, '${{ toJSON(inputs) }}');
  assert.doesNotMatch(unchanged.raw, /secrets\./);
  assert.match(
    job('plan'),
    /\n {6}review: \$\{\{ steps\.unchanged\.outputs\.sha != '' && 'false' \|\| steps\.review\.outputs\.review \}\}\n {6}skip: .*\n {6}key: \$\{\{ steps\.unchanged\.outputs\.key \}\}\n {6}approved-sha: \$\{\{ steps\.unchanged\.outputs\.sha \}\}\n/
  );
});

const planReview = /\n {6}review: (.+)\n/.exec(job('plan'))[1];
const decide = (sha, value) =>
  evaluate(planReview, {
    steps: { unchanged: { outputs: { sha } }, review: { outputs: { review: value } } },
  });

test("plan's review output is false only when an approval of the same diff was found, and empty when plan never decided", () => {
  assert.equal(decide('', 'true'), 'true');
  assert.equal(decide('', 'false'), 'false');
  assert.equal(decide('', ''), '');
  assert.equal(decide(APPROVED, 'true'), 'false');
});

test('the key names the pull request and ignores index lines, except for binary files', async (t) => {
  const first = await plan(t, { diff: fileDiff('a.txt', '111..222 100644', 'TWO') });
  assert.match(first.outputs.key, /^slicc-review-7-[0-9a-f]{32}-[0-9a-f]{16}$/);
  assert.equal(first.outputs.sha, undefined);
  const merged = await plan(t, { diff: fileDiff('a.txt', '333..444 100644', 'TWO') });
  assert.equal(merged.outputs.key, first.outputs.key);
  const changed = await plan(t, { diff: fileDiff('a.txt', '111..222 100644', 'Two') });
  assert.notEqual(changed.outputs.key, first.outputs.key);
  const image = await plan(t, { diff: binary('111..222') });
  const other = await plan(t, { diff: binary('111..555') });
  assert.notEqual(image.outputs.key, other.outputs.key);
  const workflow = await plan(t, {
    diff: fileDiff('a.txt', '111..222 100644', 'TWO'),
    env: { JOB: jobContext.replace('f'.repeat(40), 'e'.repeat(40)) },
  });
  assert.notEqual(workflow.outputs.key, first.outputs.key);
  const inputs = await plan(t, {
    diff: fileDiff('a.txt', '111..222 100644', 'TWO'),
    env: { INPUTS: '{"review-prompt":"be strict"}' },
  });
  assert.notEqual(inputs.outputs.key, first.outputs.key);
  const diffRequest = first.requests.find((request) => request.path.includes('/compare/'));
  assert.equal(diffRequest.path, `/repos/o/r/compare/${BASE}...${HEAD}`);
  const lookup = first.requests.find((request) => request.path.endsWith('/artifacts'));
  assert.equal(lookup.query.name, first.outputs.key);
});

test('a repo calling its own pipeline keys on the workflow file, not on the merge commit that runs it', async (t) => {
  const local = (sha, content) => ({
    env: {
      JOB: JSON.stringify({
        workflow_sha: sha,
        workflow_repository: 'o/r',
        workflow_file_path: '.github/workflows/pipeline.yml',
      }),
    },
    files: { '.github/workflows/pipeline.yml': content },
  });
  const diff = fileDiff('a.txt', '111..222 100644', 'TWO');
  const first = await plan(t, { diff, ...local('1'.repeat(40), 'on: workflow_call\n') });
  const merged = await plan(t, { diff, ...local('2'.repeat(40), 'on: workflow_call\n') });
  const changed = await plan(t, { diff, ...local('2'.repeat(40), 'on: [workflow_call]\n') });
  assert.match(first.outputs.key, /^slicc-review-7-/);
  assert.equal(merged.outputs.key, first.outputs.key);
  assert.notEqual(changed.outputs.key, first.outputs.key);
  const missing = await plan(t, { diff, env: local('1'.repeat(40), '').env });
  assert.deepEqual(missing.outputs, {});
});

test('an approval is an unexpired artifact of that name from a run of this repository', async (t) => {
  const diff = fileDiff('a.txt', '111..222 100644', 'TWO');
  const found = await plan(t, { diff, artifacts: [approval()] });
  assert.equal(found.outputs.sha, APPROVED);
  assert.match(found.stderr, /approved on a{40}, which has the same diff/);
  for (const artifacts of [
    [approval({ head_repository_id: 43 })],
    [{ ...approval(), expired: true }],
    [approval({ head_sha: 'not a sha' })],
    [],
  ]) {
    const missed = await plan(t, { diff, artifacts });
    assert.equal(missed.outputs.sha, undefined, JSON.stringify(artifacts));
    assert.match(missed.outputs.key, /^slicc-review-7-/);
  }
});

test('without a diff from the API there is no key, so the push is reviewed', async (t) => {
  const result = await plan(t, { diff: 'too large', status: 406 });
  assert.deepEqual(result.outputs, {});
  assert.match(
    result.stderr,
    /::warning title=Review::repos\/o\/r\/compare\/b{40}\.\.\.c{40}: 406, so this push is reviewed/
  );
});

test('carry runs only on an approval, on a light runner, and may write statuses and comments', () => {
  const header = job('carry').split('\n    steps:')[0];
  assert.match(header, /\n {4}needs: plan\n {4}if: needs\.plan\.outputs\.approved-sha != ''\n/);
  assert.match(
    header,
    /\n {4}permissions:\n {6}contents: read\n {6}issues: write\n {6}pull-requests: write\n {6}statuses: write$/
  );
  assert.doesNotMatch(job('carry'), /secrets\./);
});

test('carry posts both statuses on the head and names it in a sticky summary of the approved commit', async (t) => {
  const claude =
    '<!-- slicc-review:claude -->\n**claude: approved** on aaaaaaa, and on ddddddd with the same diff\n\nFine.';
  const codex = '<!-- slicc-review:codex -->\n**codex: denied** on eeeeeee\n\nNo.';
  const { api, requests } = await github(t, {
    [`GET /repos/o/r/commits/${APPROVED}/statuses`]: () => [
      200,
      [
        { context: 'review / claude', state: 'success', target_url: 'https://run/1' },
        { context: 'review / claude', state: 'pending', target_url: 'https://run/0' },
      ],
    ],
    'GET /repos/o/r/issues/7/comments': () => [
      200,
      [
        { id: 1, body: claude },
        { id: 2, body: codex },
      ],
    ],
  });
  const result = await run(carry.run, {
    GITHUB_API_URL: api,
    GH_TOKEN: 't',
    PR: '7',
    SHA: HEAD,
    APPROVED_SHA: APPROVED,
    REVIEWERS: '["claude","codex"]',
    RUN_URL: 'https://run/2',
  });
  assert.equal(result.status, 0, result.stderr);
  const writes = requests.filter((request) => request.method !== 'GET');
  assert.deepEqual(writes, [
    {
      method: 'POST',
      path: `/repos/o/r/statuses/${HEAD}`,
      query: {},
      body: {
        state: 'success',
        context: 'review / claude',
        description: 'approved on aaaaaaa, which has the same diff',
        target_url: 'https://run/1',
      },
    },
    {
      method: 'PATCH',
      path: '/repos/o/r/issues/comments/1',
      query: {},
      body: {
        body: '<!-- slicc-review:claude -->\n**claude: approved** on aaaaaaa, and on ccccccc with the same diff\n\nFine.',
      },
    },
    {
      method: 'POST',
      path: `/repos/o/r/statuses/${HEAD}`,
      query: {},
      body: {
        state: 'success',
        context: 'review / codex',
        description: 'approved on aaaaaaa, which has the same diff',
        target_url: 'https://run/2',
      },
    },
  ]);
});

function gate(env, findings = {}) {
  const dir = scratch();
  for (const [agent, verdict] of Object.entries(findings)) {
    mkdirSync(join(dir, `findings/findings-${agent}`), { recursive: true });
    writeFileSync(
      join(dir, `findings/findings-${agent}/findings.json`),
      JSON.stringify({ verdict })
    );
  }
  const output = join(dir, 'output');
  writeFileSync(output, '');
  const result = spawnSync('bash', ['-e', '-c', final.run], {
    cwd: dir,
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      GITHUB_OUTPUT: output,
      EVENT: 'pull_request',
      REVIEW: 'true',
      APPROVED_SHA: '',
      SKIP: '',
      PLAN: 'success',
      BEDROCK: 'true',
      FORK: 'false',
      INTEGRATION: 'success',
      LINT: 'success',
      REVIEWERS: '["claude","codex"]',
      ...env,
    },
  });
  return { status: result.status, stdout: result.stdout, output: readFileSync(output, 'utf8') };
}

test('the gate passes an approved diff on integration alone, and says approved only when both reviewers approved', () => {
  assert.equal(final.env.APPROVED_SHA, '${{ needs.plan.outputs.approved-sha }}');
  assert.deepEqual(gate({ REVIEW: 'false', APPROVED_SHA: APPROVED }), {
    status: 0,
    stdout: `approved on ${APPROVED}, which has the same diff, reviewed the same way: integration success\n`,
    output: '',
  });
  assert.equal(gate({ REVIEW: 'false', APPROVED_SHA: APPROVED, INTEGRATION: 'failure' }).status, 1);
  assert.equal(gate({ REVIEW: 'false', APPROVED_SHA: APPROVED, LINT: 'failure' }).status, 1);
  assert.deepEqual(gate({}, { claude: 'approved', codex: 'approved' }).output, 'approved=true\n');
  assert.deepEqual(gate({}, { claude: 'approved', codex: 'denied' }), {
    status: 1,
    stdout: 'claude: approved\ncodex: denied\n',
    output: '',
  });
  assert.equal(gate({ REVIEW: 'false' }).output, '');
});

test("the gate reports that plan didn't decide when plan failed before its review step, and still passes an approved diff", () => {
  const failed = gate({ REVIEW: decide('', ''), APPROVED_SHA: '', PLAN: 'failure' });
  assert.equal(failed.status, 1);
  assert.equal(
    failed.stdout,
    "::error title=Review::plan didn't decide whether this pull request gets a review (plan failure), so the change can't merge\n"
  );
  const carried = gate({ REVIEW: decide(APPROVED, 'true'), APPROVED_SHA: APPROVED });
  assert.equal(carried.status, 0);
  assert.match(carried.stdout, /^approved on a{40}, which has the same diff/);
  const reviewed = gate({ REVIEW: decide('', 'true') }, { claude: 'approved', codex: 'approved' });
  assert.deepEqual(reviewed, {
    status: 0,
    stdout: 'claude: approved\ncodex: approved\n',
    output: 'approved=true\n',
  });
  const unreviewed = gate({ REVIEW: decide('', 'false') });
  assert.equal(unreviewed.status, 0);
  assert.equal(unreviewed.stdout, 'no review for this pull request: integration success\n');
});

test('the review job stores an approval as an artifact named by the key, without failing the check', () => {
  assert.equal(saves.length, 2);
  for (const step of saves)
    assert.equal(
      step.if,
      "steps.verdict.outputs.approved == 'true' && needs.plan.outputs.key != ''"
    );
  const [write, upload] = saves;
  assert.equal(write.env.SHA, '${{ github.event.pull_request.head.sha }}');
  assert.match(upload.uses, /^actions\/upload-artifact@[0-9a-f]{40}$/);
  assert.equal(upload.continueOnError, true);
  assert.deepEqual(upload.with, {
    name: '${{ needs.plan.outputs.key }}',
    overwrite: 'true',
    path: '${{ runner.temp }}/approved/',
    'retention-days': '30',
  });
});

test('the README says when a push is not reviewed again', () => {
  assert.match(readme, /review-unchanged: true/);
  assert.match(readme, /A push whose diff both reviewers already approved isn't reviewed again/);
});
