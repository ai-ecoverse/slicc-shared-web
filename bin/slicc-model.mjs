#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  globSync,
  mkdirSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { join, matchesGlob, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inflateRawSync } from 'node:zlib';

export const MODEL = 'test-model';
export const BRANCH = 'slicc-model/prune';
const DAY = 86400000;
const WEEK = 7 * DAY;
const HALF_LIFE = 14 * DAY;
const PRIOR = 20;
const SETTLE = 6 * 3600000;
const FRESH = 20 * 3600000;
const HISTORY = 60;
const MAX_RUNS = 600;
const MASS = 20;
const MASS_SHARE = 0.05;
const EVIDENCE = 3;
const ENTITIES = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };
const TESTCASE = /<testcase\b((?:[^"'>]|"[^"]*"|'[^']*')*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g;
const BOT = ['github-actions[bot]', '41898282+github-actions[bot]@users.noreply.github.com'];

export const keyOf = (file, name) => `${file}\u0000${name}`;

export function draw(sha, file, name) {
  const hex = createHash('sha256').update(`${sha}\u0000${file}\u0000${name}`).digest('hex');
  return Number.parseInt(hex.slice(0, 13), 16) / 2 ** 52;
}

export const globs = (text) =>
  (text ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);

const matches = (file, patterns) => patterns.some((glob) => matchesGlob(file, glob));
const iso = (ms) => new Date(ms).toISOString();
const at = (value) => Date.parse(value);

export function unzip(zip) {
  const entries = [];
  const end = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  for (let at = zip.readUInt32LE(end + 16), left = zip.readUInt16LE(end + 10); left > 0; left--) {
    const size = zip.readUInt32LE(at + 20);
    const named = zip.readUInt16LE(at + 28);
    const name = zip.toString('utf8', at + 46, at + 46 + named);
    const start = zip.readUInt32LE(at + 42);
    const from = start + 30 + zip.readUInt16LE(start + 26) + zip.readUInt16LE(start + 28);
    const data = zip.subarray(from, from + size);
    entries.push([name, String(zip.readUInt16LE(at + 10) === 8 ? inflateRawSync(data) : data)]);
    at += 46 + named + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32);
  }
  return entries;
}

const unescape = (text) =>
  text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, entity) => {
    if (entity[0] !== '#') return ENTITIES[entity] ?? whole;
    const hex = entity[1].toLowerCase() === 'x';
    return String.fromCodePoint(Number.parseInt(entity.slice(hex ? 2 : 1), hex ? 16 : 10));
  });

function attribute(attrs, name) {
  const found = new RegExp(`\\b${name}="([^"]*)"`).exec(attrs);
  return found ? unescape(found[1]) : '';
}

export function testcases(xml) {
  const found = [];
  for (const [, attrs, body = ''] of xml.matchAll(TESTCASE)) {
    let status = 'pass';
    if (/<skipped\b/.test(body)) status = 'skip';
    else if (/<(failure|error)\b/.test(body)) status = 'fail';
    found.push({
      name: attribute(attrs, 'name'),
      file: attribute(attrs, 'file'),
      secs: Number(attribute(attrs, 'time')) || 0,
      status,
    });
  }
  return found;
}

export function locator(tracked) {
  const known = new Set(tracked);
  return (path) => {
    const parts = String(path).replaceAll('\\', '/').split('/');
    for (let i = 0; i < parts.length; i++) {
      const rel = parts.slice(i).join('/');
      if (known.has(rel)) return rel;
    }
    return undefined;
  };
}

function record(target, file, testcase) {
  const key = keyOf(file, testcase.name);
  const before = target.get(key);
  target.set(key, {
    file,
    name: testcase.name,
    secs: (before?.secs ?? 0) + testcase.secs,
    status: before?.status === 'fail' ? 'fail' : testcase.status,
  });
}

function times(text, locate, walls) {
  for (const line of text.split('\n').filter(Boolean)) {
    try {
      const { file, ms } = JSON.parse(line);
      const rel = locate(file);
      if (rel) walls.set(rel, (walls.get(rel) ?? 0) + ms / 1000);
    } catch {}
  }
}

function sampledKeys(pick) {
  return new Set(
    Object.entries(pick?.sampled ?? {}).flatMap(([file, names]) =>
      names.map((name) => keyOf(file, name))
    )
  );
}

function reports(text, target, locate) {
  for (const testcase of testcases(text)) {
    const file = locate(testcase.file);
    if (file && testcase.status !== 'skip') record(target, file, testcase);
  }
}

function parsePick(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export function readRun(entries, meta, locate) {
  const first = new Map();
  const retry = new Map();
  const walls = new Map();
  let pick;
  for (const [name, text] of entries) {
    if (name.endsWith('pick.json')) pick = parsePick(text);
    else if (name.endsWith('.times')) times(text, locate, walls);
    else if (name.endsWith('.retry.xml')) reports(text, retry, locate);
    else if (name.endsWith('.xml')) reports(text, first, locate);
  }
  const queued = (meta.branch ?? '').startsWith('gh-readonly-queue/');
  return {
    ...meta,
    event: pick?.event ?? (queued ? 'merge_group' : 'pull_request'),
    changed: new Set(pick?.changed ?? []),
    sample: Number(pick?.sample) || 0,
    sampled: sampledKeys(pick),
    first,
    retry,
    walls,
  };
}

export function passes(runs) {
  const passed = new Map();
  for (const run of runs) {
    const set = passed.get(run.sha) ?? new Set();
    for (const source of [run.first, run.retry])
      for (const [key, test] of source) if (test.status === 'pass') set.add(key);
    passed.set(run.sha, set);
  }
  return passed;
}

export function realFailures(run, passed, quiet) {
  const failing = [...run.first].filter(([, test]) => test.status === 'fail');
  const mass = failing.length >= Math.max(MASS, MASS_SHARE * run.first.size);
  if (mass || matches(run.branch ?? '', quiet)) return new Set();
  const edited = run.event === 'pull_request' ? run.changed : new Set();
  const real = new Set();
  for (const [key, test] of failing) {
    if (edited.has(test.file) || run.retry.get(key)?.status === 'pass') continue;
    if (passed.get(run.sha)?.has(key)) continue;
    real.add(key);
  }
  return real;
}

const decay = (value, from, to) => value * 0.5 ** (Math.max(0, to - from) / HALF_LIFE);

export function emptyModel(now) {
  return {
    version: 1,
    built: iso(now),
    through: null,
    since: null,
    pruned: null,
    week: [],
    tests: {},
    files: {},
  };
}

function absorbTest(model, key, test, run, real) {
  const when = at(run.created);
  const entry = (model.tests[key] ??= {
    file: test.file,
    name: test.name,
    secs: test.secs,
    first: run.created,
    seen: run.created,
    fail: null,
    n: 0,
    e: 0,
    f: 0,
    at: run.created,
  });
  const weight = run.sample > 0 && run.sampled.has(key) ? 1 / run.sample : 1;
  entry.e = decay(entry.e, at(entry.at), when) + weight;
  entry.f = decay(entry.f, at(entry.at), when);
  entry.at = run.created;
  entry.seen = run.created;
  entry.secs = 0.7 * entry.secs + 0.3 * test.secs;
  if (real.has(key)) {
    entry.f += 1;
    entry.fail = run.created;
    entry.n = 0;
  } else entry.n += weight;
}

export function absorb(model, run, real) {
  for (const [key, test] of run.first) absorbTest(model, key, test, run, real);
  for (const [file, wall] of run.walls) {
    const entry = (model.files[file] ??= { wall, seen: run.created });
    entry.wall = 0.7 * entry.wall + 0.3 * wall;
    entry.seen = run.created;
  }
  model.week.push(run.created);
  model.since ??= run.created;
}

export function tidy(model, now) {
  const stale = now - HISTORY * DAY;
  for (const [key, entry] of Object.entries(model.tests))
    if (at(entry.seen) < stale) delete model.tests[key];
  for (const [file, entry] of Object.entries(model.files))
    if (at(entry.seen) < stale) delete model.files[file];
  model.week = model.week.filter((created) => at(created) > now - WEEK);
}

function byFile(model) {
  const files = new Map();
  for (const entry of Object.values(model.tests)) {
    const list = files.get(entry.file) ?? [];
    list.push(entry);
    files.set(entry.file, list);
  }
  return files;
}

const overhead = (model, file, tests) =>
  Math.max(0, (model.files[file]?.wall ?? 0) - tests.reduce((sum, test) => sum + test.secs, 0));

export function predictor(model) {
  const now = at(model.built);
  const sums = new Map();
  let e = 0;
  let f = 0;
  for (const entry of Object.values(model.tests)) {
    const te = decay(entry.e, at(entry.at), now);
    const tf = decay(entry.f, at(entry.at), now);
    const sum = sums.get(entry.file) ?? { e: 0, f: 0 };
    sum.e += te;
    sum.f += tf;
    sums.set(entry.file, sum);
    e += te;
    f += tf;
  }
  const repo = (f + 1) / (e + PRIOR);
  const runs = model.week.length;
  return (entry) => {
    const sum = sums.get(entry.file) ?? { e: 0, f: 0 };
    const file = (sum.f + PRIOR * repo) / (sum.e + PRIOR);
    const rate =
      (decay(entry.f, at(entry.at), now) + PRIOR * file) /
      (decay(entry.e, at(entry.at), now) + PRIOR);
    return 1 - Math.exp(-rate * runs);
  };
}

function reasonFor(entry, { sha, changed, strict, horizon, sample }) {
  if (matches(entry.file, strict)) return 'strict';
  if (changed.has(entry.file)) return 'changed';
  if (at(entry.first) > horizon) return 'new';
  if (entry.fail && at(entry.fail) > horizon) return 'failed';
  if (draw(sha, entry.file, entry.name) < sample) return 'sampled';
  return '';
}

function shares(model, grouped, skipped) {
  const share = {};
  for (const [file, tests] of grouped) {
    const extra = overhead(model, file, tests);
    const all = tests.reduce((sum, test) => sum + test.secs, 0) + extra;
    const kept = tests
      .filter((test) => !skipped.has(keyOf(test.file, test.name)))
      .reduce((sum, test) => sum + test.secs, extra);
    if (all > 0 && kept < all) share[file] = kept / all;
  }
  return share;
}

export function choose(model, options) {
  const { files = [], window = 30 } = options;
  const rules = {
    sha: options.sha,
    changed: new Set(options.changed ?? []),
    strict: options.strict ?? [],
    horizon: at(model.built) - window * DAY,
    sample: options.sample ?? 0,
  };
  const skip = {};
  const sampled = {};
  const skipped = new Set();
  const entries = Object.values(model.tests);
  for (const entry of entries) {
    const reason = reasonFor(entry, rules);
    if (reason === 'sampled') (sampled[entry.file] ??= []).push(entry.name);
    if (reason) continue;
    (skip[entry.file] ??= []).push(entry.name);
    skipped.add(keyOf(entry.file, entry.name));
  }
  if (skipped.size === entries.length)
    return { skip: {}, drop: [], share: {}, sampled: {}, skipped: 0, tests: entries.length };
  const grouped = byFile(model);
  const drop = files.filter(
    (file) =>
      grouped.has(file) && grouped.get(file).every((test) => skipped.has(keyOf(file, test.name)))
  );
  const share = shares(model, grouped, skipped);
  for (const file of drop) delete share[file];
  return { skip, drop, share, sampled, skipped: skipped.size, tests: entries.length };
}

export function plan(model, options) {
  const { files = [], strict = [], window = 30, value = 7200 } = options;
  const horizon = at(model.built) - window * DAY;
  const chance = predictor(model);
  const quiet = (test) => at(test.first) <= horizon && !(test.fail && at(test.fail) > horizon);
  const grouped = byFile(model);
  const remove = [];
  const partial = [];
  for (const file of files) {
    const tests = grouped.get(file);
    if (!tests || matches(file, strict)) continue;
    const cost = tests.reduce((sum, test) => sum + test.secs, overhead(model, file, tests));
    const runs = Math.min(...tests.map((test) => test.n));
    const row = { file, tests: tests.length, runs, cost, chance: Math.max(...tests.map(chance)) };
    if (tests.every(quiet) && runs * cost >= EVIDENCE * value) remove.push(row);
    else
      for (const test of tests)
        if (quiet(test) && test.n * test.secs >= EVIDENCE * value)
          partial.push({
            file,
            name: test.name,
            runs: test.n,
            cost: test.secs,
            chance: chance(test),
          });
  }
  const order = (a, b) => b.runs * b.cost - a.runs * a.cost || a.file.localeCompare(b.file);
  return { remove: remove.sort(order), partial: partial.sort(order) };
}

function client(ctx) {
  return async (method, path, payload) => {
    const response = await fetch(`${ctx.api}/${path}`, {
      method,
      headers: {
        authorization: `Bearer ${ctx.token}`,
        accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
        ...(payload ? { 'content-type': 'application/json' } : {}),
      },
      body: payload ? JSON.stringify(payload) : undefined,
      signal: AbortSignal.timeout(60000),
    });
    if (!response.ok) throw new Error(`${method} ${path}: ${response.status}`);
    if (response.status === 204) return null;
    return path.endsWith('/zip') ? Buffer.from(await response.arrayBuffer()) : response.json();
  };
}

async function artifacts(call, ctx, name, stop = () => false) {
  const found = [];
  for (let page = 1; page <= 10; page++) {
    const { artifacts: batch = [] } = await call(
      'GET',
      `repos/${ctx.repo}/actions/artifacts?name=${name}&per_page=100&page=${page}`
    );
    found.push(...batch.filter((artifact) => !artifact.expired));
    if (batch.length < 100 || batch.some(stop)) break;
  }
  return found.filter((artifact) => !stop(artifact));
}

async function loadModel(call, ctx, artifact) {
  const zip = await call('GET', `repos/${ctx.repo}/actions/artifacts/${artifact.id}/zip`);
  const entry = unzip(zip).find(([name]) => name.endsWith('model.json'));
  return entry ? JSON.parse(entry[1]) : undefined;
}

async function latestModel(call, ctx, before = Number.POSITIVE_INFINITY) {
  const found = (await artifacts(call, ctx, MODEL)).sort(
    (a, b) => at(b.created_at) - at(a.created_at)
  );
  const artifact = found.find((candidate) => at(candidate.created_at) <= before) ?? found.at(-1);
  if (!artifact) return undefined;
  const model = await loadModel(call, ctx, artifact);
  return model ? { model, artifact } : undefined;
}

function git(args, options = {}) {
  const run = spawnSync('git', args, { encoding: 'utf8', ...options });
  if (run.status !== 0)
    throw new Error(`git ${args[0]}: ${(run.stderr ?? '').trim().split('\n')[0]}`);
  return run.stdout;
}

function output(env, line) {
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `${line}\n`);
}

export function context(env) {
  return {
    api: env.GITHUB_API_URL || 'https://api.github.com',
    repo: env.GITHUB_REPOSITORY,
    token: env.GH_TOKEN ?? '',
    now: env.NOW ? at(env.NOW) : Date.now(),
    mode: env.MODE || 'build',
    window: Number(env.WINDOW || 30),
    sample: Number(env.SAMPLE ?? 0.1),
    value: Number(env.VALUE || 7200),
    strict: globs(env.STRICT),
    quiet: globs(env.QUIET),
    glob: env.GLOB || 'test/integration/**/*.test.mjs',
    out: env.OUT || 'model',
  };
}

const testFiles = (glob) =>
  globSync(glob, { exclude: (file) => file.includes('node_modules') })
    .map((file) => normalize(file))
    .sort();

async function timings(call, ctx, through, cutoff, fresh) {
  const found = await artifacts(
    call,
    ctx,
    'timings',
    (artifact) => at(artifact.created_at) <= through
  );
  const usable = found
    .filter((artifact) => at(artifact.created_at) <= cutoff)
    .filter(
      (artifact) =>
        artifact.workflow_run?.head_repository_id === artifact.workflow_run?.repository_id
    )
    .sort((a, b) => at(a.created_at) - at(b.created_at));
  return fresh ? usable.slice(-MAX_RUNS) : usable.slice(0, MAX_RUNS);
}

async function absorbRuns(call, ctx, model) {
  const cutoff = ctx.now - SETTLE;
  const through = model.through ? at(model.through) : ctx.now - HISTORY * DAY;
  const list = await timings(call, ctx, through, cutoff, !model.through);
  const locate = locator(git(['ls-files', '-z']).split('\0').filter(Boolean));
  const runs = [];
  for (const artifact of list) {
    const zip = await call('GET', `repos/${ctx.repo}/actions/artifacts/${artifact.id}/zip`);
    const meta = {
      id: artifact.workflow_run?.id,
      sha: artifact.workflow_run?.head_sha,
      branch: artifact.workflow_run?.head_branch,
      created: artifact.created_at,
    };
    runs.push(readRun(unzip(zip), meta, locate));
  }
  const passed = passes(runs);
  let real = 0;
  for (const run of runs) {
    const failures = realFailures(run, passed, ctx.quiet);
    real += failures.size;
    absorb(model, run, failures);
  }
  model.through = list.length === MAX_RUNS ? list.at(-1).created_at : iso(cutoff);
  return { runs: runs.length, real };
}

export async function build(env = process.env) {
  const ctx = context(env);
  const call = client(ctx);
  const previous = await latestModel(call, ctx).catch((error) => {
    console.log(`model: no earlier model (${error.message})`);
    return undefined;
  });
  const due = (model) =>
    ctx.mode === 'prune' && (!model?.pruned || ctx.now - at(model.pruned) >= WEEK);
  if (previous && ctx.now - at(previous.model.built) < FRESH && !due(previous.model)) {
    console.log(`model: the model built ${previous.model.built} is fresh, nothing to do`);
    output(env, 'upload=false');
    return 0;
  }
  const model = previous?.model ?? emptyModel(ctx.now);
  const { runs, real } = await absorbRuns(call, ctx, model);
  model.built = iso(ctx.now);
  tidy(model, ctx.now);
  if (due(model)) {
    await prune(model, ctx, call, env).catch((error) => {
      console.log(`::warning title=Test model::the weekly prune failed: ${error.message}`);
    });
    model.pruned = iso(ctx.now);
  }
  mkdirSync(ctx.out, { recursive: true });
  writeFileSync(join(ctx.out, 'model.json'), `${JSON.stringify(model)}\n`);
  output(env, 'upload=true');
  console.log(
    `model: ${Object.keys(model.tests).length} tests, ${runs} new runs with ${real} real failures, history since ${model.since ?? 'now'}, through ${model.through}`
  );
  return 0;
}

function changedFiles(env) {
  const tested = env.GITHUB_SHA;
  let base = env.BASE;
  if (env.EVENT === 'pull_request') {
    git(['fetch', '--no-tags', '--quiet', '--depth=2', 'origin', tested]);
    base = `${tested}^1`;
  } else git(['fetch', '--no-tags', '--quiet', '--depth=1', 'origin', base]);
  return git(['diff', '--name-only', '-z', base, tested]).split('\0').filter(Boolean);
}

async function pickModel(call, ctx, sha) {
  const { commit } = await call('GET', `repos/${ctx.repo}/commits/${sha}`);
  return latestModel(call, ctx, at(commit.committer.date));
}

function summary(pick, model) {
  if (!model) return `model: running every test (${pick.why})`;
  const files = Object.keys(pick.skip).length;
  const share = pick.tests ? Math.round((100 * (pick.tests - pick.skipped)) / pick.tests) : 100;
  return `model: running ${pick.tests - pick.skipped} of ${pick.tests} known tests (${share}%), skipping ${pick.skipped} in ${files} files and ${pick.drop.length} whole files; model built ${model.built}, ${Math.round(pick.sample * 100)}% sampled by ${pick.sha}`;
}

export async function select(env = process.env) {
  const ctx = context(env);
  const pick = {
    version: 1,
    event: env.EVENT,
    sha: env.SHA,
    sample: ctx.sample,
    window: ctx.window,
    changed: [],
    model: null,
    skip: {},
    drop: [],
    share: {},
    sampled: {},
    skipped: 0,
    tests: 0,
    why: '',
  };
  let model;
  try {
    pick.changed = changedFiles(env);
    const selecting = ['select', 'prune'].includes(ctx.mode) && env.EVENT === 'pull_request';
    pick.why = selecting
      ? 'no model yet'
      : `${env.EVENT === 'pull_request' ? `test-model is ${ctx.mode}` : 'not a pull request'}`;
    const found = selecting ? await pickModel(client(ctx), ctx, env.SHA) : undefined;
    model = found?.model;
    if (model) {
      pick.model = { artifact: found.artifact.id, built: model.built };
      Object.assign(
        pick,
        choose(model, {
          sha: env.SHA,
          changed: pick.changed,
          strict: ctx.strict,
          sample: ctx.sample,
          window: ctx.window,
          files: testFiles(ctx.glob),
        })
      );
    }
  } catch (error) {
    pick.why = `the model failed: ${error.message}`;
    console.log(`::warning title=Test model::running every test (${error.message})`);
  }
  mkdirSync(ctx.out, { recursive: true });
  writeFileSync(join(ctx.out, 'pick.json'), `${JSON.stringify(pick)}\n`);
  console.log(summary(pick, model));
  return 0;
}

const minutes = (secs) => (secs >= 60 ? `${(secs / 60).toFixed(1)} min` : `${secs.toFixed(1)} s`);
const percent = (p) => `${(100 * p).toFixed(p < 0.01 ? 2 : 1)}%`;
const cell = (text) => String(text).replaceAll('|', '\\|').replaceAll('\n', ' ');

export function body({ remove, partial }, ctx) {
  const lines = [
    `These ${remove.length} test files have not had a real failure in ${ctx.window} days, and they ran often enough that keeping them costs more than they are likely to catch: their runs since their last real failure, times their cost per run, are at least ${EVIDENCE} times the value of a caught failure (\`test-model-value\`, ${minutes(ctx.value)} of CI). A real failure is one that is not flaky, not part of a run where most tests failed, and not on a pull request that edits the test.`,
    '',
    '| File | Tests | Runs since its last real failure | Cost per run | Chance of a real failure next week |',
    '|---|---:|---:|---:|---:|',
    ...remove.map(
      (row) =>
        `| \`${cell(row.file)}\` | ${row.tests} | ${Math.round(row.runs)} | ${minutes(row.cost)} | ${percent(row.chance)} |`
    ),
  ];
  if (partial.length) {
    lines.push(
      '',
      `Single tests that meet the same rule in files that stay, for a person to remove (${partial.length}):`,
      ''
    );
    lines.push('| File | Test | Runs | Cost per run |', '|---|---|---:|---:|');
    for (const row of partial.slice(0, 50))
      lines.push(
        `| \`${cell(row.file)}\` | ${cell(row.name)} | ${Math.round(row.runs)} | ${minutes(row.cost)} |`
      );
  }
  lines.push(
    '',
    'Close this pull request to keep the files: the next weekly run opens it again only if they still qualify.'
  );
  lines.push(
    '',
    'The workflow token opened this pull request, so CI does not start on its own: close and reopen it to run the checks.'
  );
  return `${lines.join('\n')}\n`;
}

export async function prune(model, ctx, call, env = process.env) {
  const found = plan(model, {
    files: testFiles(ctx.glob),
    strict: ctx.strict,
    window: ctx.window,
    value: ctx.value,
  });
  if (found.remove.length === 0) {
    console.log(`model: prune: no test file qualifies (${found.partial.length} single tests do)`);
    return found;
  }
  const base = env.GITHUB_REF_NAME || 'main';
  const identity = ['-c', `user.name=${BOT[0]}`, '-c', `user.email=${BOT[1]}`];
  git(['checkout', '-q', '-B', BRANCH]);
  git(['rm', '-q', '--', ...found.remove.map((row) => row.file)]);
  const title = `test: remove ${found.remove.length} test file${found.remove.length === 1 ? '' : 's'} with no real failure in ${ctx.window} days`;
  git([...identity, 'commit', '-q', '-m', title]);
  git(['push', '-q', '--force', 'origin', `HEAD:refs/heads/${BRANCH}`]);
  const owner = ctx.repo.split('/')[0];
  const open = await call('GET', `repos/${ctx.repo}/pulls?state=open&head=${owner}:${BRANCH}`);
  const text = body(found, ctx);
  if (open.length)
    await call('PATCH', `repos/${ctx.repo}/pulls/${open[0].number}`, { title, body: text });
  else await call('POST', `repos/${ctx.repo}/pulls`, { title, body: text, head: BRANCH, base });
  console.log(
    `model: prune: ${open.length ? 'updated' : 'opened'} the pull request removing ${found.remove.map((row) => row.file).join(', ')}`
  );
  return found;
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  const [mode] = argv;
  if (mode === 'build') return build(env);
  if (mode === 'select') return select(env);
  console.error('usage: slicc-model build|select');
  return 2;
}

if (
  process.argv[1] &&
  existsSync(process.argv[1]) &&
  realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  process.exitCode = await main().catch((error) => {
    console.log(`::warning title=Test model::${error.message}`);
    return 0;
  });
}
