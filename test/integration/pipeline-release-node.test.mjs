import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { steps } from './pipeline-steps.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));
const text = readFileSync(`${root}/.github/workflows/pipeline.yml`, 'utf8');
const readme = readFileSync(`${root}/README.md`, 'utf8');

function jobs() {
  const body = text.slice(text.indexOf('\njobs:\n'));
  const found = {};
  let current;
  for (const line of body.split('\n')) {
    const job = /^ {2}([a-z-]+):\s*$/.exec(line);
    if (job) {
      current = job[1];
      found[current] = [];
    } else if (current) {
      found[current].push(line);
    }
  }
  return found;
}

function input(name) {
  const at = text.indexOf(`\n      ${name}:\n`);
  assert.ok(at >= 0 && at < text.indexOf('\njobs:\n'), `no ${name} input`);
  const fields = {};
  for (const line of text
    .slice(at + 1)
    .split('\n')
    .slice(1)) {
    const entry = /^ {8}([a-z-]+): (.*)$/.exec(line);
    if (!entry) break;
    fields[entry[1]] = entry[2];
  }
  return fields;
}

const versions = (name) =>
  steps(name)
    .filter((step) => step.uses?.startsWith('actions/setup-node@'))
    .map((step) => step.with['node-version']);

function satisfies(range, version) {
  const parse = (v) => v.split('.').map(Number);
  const cmp = (a, b) => {
    for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] - b[i];
    return 0;
  };
  const ops = {
    '>=': (c) => c >= 0,
    '>': (c) => c > 0,
    '<=': (c) => c <= 0,
    '<': (c) => c < 0,
  };
  return range.split(/\s+/).every((part) => {
    const [, op, bound] = /^(>=|>|<=|<)(\d+(?:\.\d+){0,2})$/.exec(part) ?? [];
    assert.ok(op, `cannot read ${part}`);
    const full = [...parse(bound), 0, 0].slice(0, 3);
    return ops[op](cmp(parse(version), full));
  });
}

test('release-node-version is a string input whose default guarantees Node 26.13 or newer', () => {
  assert.deepEqual(input('node-version'), { type: 'string', default: "'24'" });
  const fields = input('release-node-version');
  assert.equal(fields.type, 'string');
  const range = /^'(.*)'$/.exec(fields.default)?.[1];
  assert.equal(range, '>=26.13.0 <27');
  for (const version of ['26.13.0', '26.13.1', '26.20.4'])
    assert.ok(satisfies(range, version), version);
  for (const version of ['24.11.0', '26.0.0', '26.12.9', '27.0.0'])
    assert.ok(!satisfies(range, version), version);
});

test('release sets up Node at release-node-version and nothing else does', () => {
  const all = jobs();
  assert.deepEqual(versions('release'), [
    '${{ inputs.release-node-version }}',
    '${{ inputs.release-node-version }}',
  ]);
  for (const name of Object.keys(all)) {
    if (name === 'release') continue;
    for (const version of versions(name)) assert.equal(version, '${{ inputs.node-version }}', name);
  }
  assert.equal(text.split('inputs.release-node-version').length - 1, 2);
});

test('the README lists release-node-version with its default', () => {
  assert.match(readme, /^\| `node-version` \| `24` \| every job but `release` \|$/m);
  assert.match(readme, /^\| `release-node-version` \| `>=26\.13\.0 <27` \| `release` alone, /m);
});
