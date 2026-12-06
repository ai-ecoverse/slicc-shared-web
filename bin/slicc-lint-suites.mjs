#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'acorn';

const SUITES = 'test/integration';
const NAME = 'slicc-lint-suites';
const REGISTERS = new Set(['test', 'it', 'describe', 'suite']);
const MODES = new Set(['skip', 'only', 'todo']);
const SCOPES = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression']);

const called = ({ type, callee }) => {
  if (type !== 'CallExpression') return null;
  if (callee.type === 'Identifier') return callee.name;
  const mode =
    callee.type === 'MemberExpression' &&
    !callee.computed &&
    callee.object.type === 'Identifier' &&
    MODES.has(callee.property.name);
  return mode ? callee.object.name : null;
};

const registers = (node) => REGISTERS.has(called(node));

const awaits = (node) =>
  node.type === 'AwaitExpression' ||
  (node.type === 'ForOfStatement' && node.await) ||
  (node.type === 'VariableDeclaration' && node.kind === 'await using');

function holds(node, wanted) {
  if (SCOPES.has(node.type)) return false;
  if (wanted(node)) return true;
  return Object.values(node)
    .flat()
    .some((child) => typeof child?.type === 'string' && holds(child, wanted));
}

function check(source, file) {
  let body;
  try {
    ({ body } = parse(source, { ecmaVersion: 'latest', sourceType: 'module', locations: true }));
  } catch (error) {
    return [
      `${file}:${error.loc.line}: does not parse (${error.message}), so its awaits can't be checked`,
    ];
  }
  const first = body.findIndex((statement) => holds(statement, registers));
  if (first < 0) return [];
  const line = body[first].loc.start.line;
  return body
    .slice(first)
    .filter((statement) => holds(statement, awaits))
    .map(
      (statement) =>
        `${file}:${statement.loc.start.line}: a top-level await after the first test (line ${line}): node:test runs the root after() hooks once the tests registered so far end, so when the test model or --test-name-pattern skips them, a hook such as after(() => chrome.close()) closes the browser before the tests below run; await above the first test`
    );
}

function run(root) {
  const dir = join(root, SUITES);
  if (!existsSync(dir)) return { count: 0, problems: [], missing: true };
  const files = readdirSync(dir)
    .filter((name) => name.endsWith('.test.mjs'))
    .sort();
  const problems = files.flatMap((name) =>
    check(readFileSync(join(dir, name), 'utf8'), `${SUITES}/${name}`)
  );
  return { count: files.length, problems, missing: false };
}

function report({ count, problems, missing }) {
  for (const problem of problems) console.error(`${NAME}: ${problem}`);
  if (problems.length) {
    console.error(`${NAME}: FAIL ${problems.length} problem${problems.length === 1 ? '' : 's'}`);
    return 1;
  }
  if (missing) {
    console.log(`${NAME}: PASS 0 suites, no ${SUITES}/ here`);
    return 0;
  }
  console.log(`${NAME}: PASS ${count} suites register every test before a top-level await`);
  return 0;
}

process.exitCode = report(run(process.cwd()));
