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

const counted = (n) => Number.isInteger(n) && n > 0;

function limits(root) {
  let pkg;
  try {
    pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  } catch {
    return { limit: null };
  }
  const option = pkg?.slicc?.suiteLines;
  if (option === undefined) return { limit: null };
  const exceptions = option?.exceptions ?? {};
  const valid =
    counted(option?.limit) &&
    typeof exceptions === 'object' &&
    !Array.isArray(exceptions) &&
    Object.entries(exceptions).every(
      ([name, lines]) => /^[\w.-]+\.test\.mjs$/.test(name) && counted(lines)
    );
  if (!valid)
    return {
      error: `package.json slicc.suiteLines must be { "limit": <lines>, "exceptions": { "<name>.test.mjs": <lines> } }, not ${JSON.stringify(option)}`,
    };
  return { limit: option.limit, exceptions };
}

const lines = (source) => source.split('\n').length - (source.endsWith('\n') ? 1 : 0);

function measure(sizes, { limit, exceptions }) {
  const problems = [];
  for (const [name, n] of sizes) {
    const file = `${SUITES}/${name}`;
    const allowed = exceptions[name];
    if (allowed === undefined) {
      if (n > limit)
        problems.push(
          `${file}: ${n} lines, over the ${limit}-line limit (package.json slicc.suiteLines): a shard runs whole files, so split it along its describe groups into files of at most ${limit} lines, with shared fixtures in a helper .mjs`
        );
    } else if (n <= limit)
      problems.push(
        `${file}: ${n} lines fits the ${limit}-line limit, so drop its exception from package.json slicc.suiteLines`
      );
    else if (n > allowed)
      problems.push(
        `${file}: ${n} lines, more than the ${allowed} its exception in package.json slicc.suiteLines allows: an exception only shrinks, so split the file rather than grow it`
      );
  }
  for (const name of Object.keys(exceptions))
    if (!sizes.has(name))
      problems.push(
        `${SUITES}/${name}: package.json slicc.suiteLines excepts a suite that isn't here, so drop its exception`
      );
  return problems;
}

function run(root) {
  const dir = join(root, SUITES);
  const config = limits(root);
  if (config.error) return { count: 0, problems: [config.error], missing: false };
  if (!existsSync(dir)) return { count: 0, problems: [], missing: true };
  const files = readdirSync(dir)
    .filter((name) => name.endsWith('.test.mjs'))
    .sort();
  const sizes = new Map();
  const problems = files.flatMap((name) => {
    const source = readFileSync(join(dir, name), 'utf8');
    sizes.set(name, lines(source));
    return check(source, `${SUITES}/${name}`);
  });
  if (config.limit === null) return { count: files.length, problems, missing: false };
  problems.push(...measure(sizes, config));
  const excepted = Object.keys(config.exceptions).length;
  return { count: files.length, problems, missing: false, limit: config.limit, excepted };
}

function report({ count, problems, missing, limit, excepted }) {
  for (const problem of problems) console.error(`${NAME}: ${problem}`);
  if (problems.length) {
    console.error(`${NAME}: FAIL ${problems.length} problem${problems.length === 1 ? '' : 's'}`);
    return 1;
  }
  if (missing) {
    console.log(`${NAME}: PASS 0 suites, no ${SUITES}/ here`);
    return 0;
  }
  const fit =
    limit === undefined
      ? ''
      : `, ${count - excepted} within ${limit} lines${excepted ? `, ${excepted} excepted` : ''}`;
  console.log(`${NAME}: PASS ${count} suites register every test before a top-level await${fit}`);
  return 0;
}

process.exitCode = report(run(process.cwd()));
