import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const sha = 'e2babd275809ef7afbd3588f4d2d260bd278f8ee';
const names = ['check', 'comments', 'lib', 'marker'];
const repo = fileURLToPath(new URL('../../', import.meta.url));
const vendored = join(repo, 'bin', 'no-comment');
const wrapper = join(repo, 'bin', 'slicc-lint-comments.sh');
const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'slicc-no-comment-vendored-')));
const upstream = join(scratch, 'upstream', 'bin');
const removed =
  '  } catch {\n    // JSONC that is not yet valid JSON after comment strip — comment hits stand.\n  }\n';
const sources = {};
let count = 0;

after(() => rmSync(scratch, { recursive: true, force: true }));

before(async () => {
  mkdirSync(join(upstream, 'no-comment'), { recursive: true });
  for (const name of names) {
    const url = `https://raw.githubusercontent.com/ai-ecoverse/slicc/${sha}/packages/dev-tools/no-comment/${name}.mjs`;
    let response;
    for (let attempt = 1; attempt <= 3; attempt++) {
      response = await fetch(url).catch((error) => ({ ok: false, status: error.message }));
      if (response.ok) break;
      await new Promise((resolve) => setTimeout(resolve, attempt * 2000));
    }
    assert.ok(response.ok, `${url}: ${response.status}`);
    sources[name] = await response.text();
    writeFileSync(join(upstream, 'no-comment', `${name}.mjs`), sources[name]);
  }
  copyFileSync(wrapper, join(upstream, 'slicc-lint-comments.sh'));
  chmodSync(join(upstream, 'slicc-lint-comments.sh'), 0o755);
});

const workflow = (annotation) =>
  `on: push\njobs:\n  a:\n    runs-on: ubuntu-latest\n    env:\n      ${annotation}\n      TOOL: 1.2.3\n    steps:\n      - run: echo "$TOOL"\n`;

const dirty = {
  'src/a.ts': [
    "const a = 'it\\'s // fine';",
    'const b = /a\\/b/g; // regex',
    'const c = `x ${a} // in template`;',
    '/** doc */',
    'export const d = 1; /* block */',
    '// @ts-expect-error kept',
    '',
  ].join('\n'),
  'src/run.mjs': '#!/usr/bin/env node\nconsole.log(1);\n',
  'src/b.jsx': 'const e = <div>{/* jsx */}</div>;\n',
  'styles/a.css': "a { content: '/* no */'; } /* yes */\n",
  'ios/A.swift': 'let s = "// no" // yes\n/* a /* b */ c */\n// swiftlint:disable all\n',
  'cmd/main.go': [
    '//go:build wasm',
    'package main',
    '',
    '//go:wasmimport env f',
    '// go:wasmimport env g',
    'var s = `// raw` + "// q" // trailing',
    '',
  ].join('\n'),
  'go.mod':
    'module m\n\nrequire (\n\ta v1 // indirect\n\tb v1 // why\n)\nrequire c v1 // indirect\n',
  'scripts/x.sh': '#!/bin/sh\n# shellcheck disable=SC2086\necho "a # no" # yes\nx=1#no\n',
  '.github/workflows/ci.yml': workflow('# renovate: datasource=npm depName=pkg'),
  '.github/workflows/bad.yml': workflow('# bump this by hand'),
  '.github/actions/setup/action.yml': workflow(
    '# renovate: datasource=github-releases depName=o/r extractVersion=^v(?<version>.+)$'
  ),
  'config.yml': workflow('# renovate: datasource=npm depName=pkg'),
  '.gitignore': 'node_modules\n# ignored\n',
  Makefile: 'all:\n\techo hi # make\n',
  '.husky/pre-commit': 'npm test # hook\n',
  'page.html': '<p>a</p>\n<!-- drop\nme -->\n<!-- prettier-ignore -->\n',
  'icon.svg': '<svg><!-- svg --></svg>\n',
  'data.json': '{ "a": [{ "$comment": "x" }] }\n',
  'tsconfig.json': '{\n  "compilerOptions": {} // jsonc\n}\n',
  '.swift-format': '{ "a": 1 /* fmt */ }\n',
  'AGENTS.md': '# agents\n',
  'README.md': '# readme\n',
  'CLAUDE.md': '# claude\n',
  'docs/guide.md': '# guide\n',
  'notes.md': '# notes\n',
  '.agents/skills/a/SKILL.md': '# skill\n',
  'packages/vfs-root/shared/x.md': '# product\n',
  LICENSE: 'Apache-2.0 // not code\n',
  'package-lock.json': '{ "a": 1 } // lock\n',
  'image.png': '// binary\n',
  'notes.txt': '// text\n',
};

const clean = {
  'src/a.ts': "export const a = 'x // y';\n",
  'src/run.mjs': '#!/usr/bin/env node\nconsole.log(1);\n',
  'scripts/x.sh': '#!/bin/sh\necho "# not a comment"\n',
  '.github/workflows/ci.yml': workflow('# renovate: datasource=npm depName=pkg'),
  '.gitignore': 'node_modules\n',
  'AGENTS.md': '# agents\n',
  'README.md': '# readme\n',
  LICENSE: 'Apache-2.0\n',
};

function tree(files, { marker = false, link = false } = {}) {
  const dir = join(scratch, `tree-${++count}`);
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), body);
  }
  if (marker) writeFileSync(join(dir, '.no-comment'), '');
  if (link) symlinkSync('a.ts', join(dir, 'src', 'link.ts'));
  spawnSync('git', ['init', '-q'], { cwd: dir });
  spawnSync('git', ['add', '-A', '--', ':/'], { cwd: dir });
  return dir;
}

function run(command, args, cwd, env = process.env) {
  const result = spawnSync(command, args, { cwd, env, encoding: 'utf8' });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

test(`the vendored checker is slicc's no-comment checker at ${sha.slice(0, 7)}, less its one comment`, () => {
  for (const name of names) {
    const ours = readFileSync(join(vendored, `${name}.mjs`), 'utf8');
    const theirs =
      name === 'comments' ? sources[name].replace(removed, '  } catch {}\n') : sources[name];
    assert.equal(ours, theirs, name);
  }
  assert.equal(sources.comments.split(removed).length, 2);
});

test(`the vendored checker reports exactly what the checker at ${sha.slice(0, 7)} reports`, () => {
  const trees = [
    tree(dirty, { link: true }),
    tree(dirty, { marker: true }),
    tree(clean),
    tree(clean, { marker: true }),
  ];
  const calls = [['--force'], [], ['--help'], ['-h'], ['--root', trees[1]], ['--root']];
  let compared = 0;
  for (const dir of trees) {
    for (const args of calls) {
      const theirs = run(
        process.execPath,
        [join(upstream, 'no-comment', 'check.mjs'), ...args],
        dir
      );
      const ours = run(process.execPath, [join(vendored, 'check.mjs'), ...args], dir);
      assert.deepEqual(ours, theirs, `${dir} ${args.join(' ')}`);
      compared++;
    }
  }
  const forced = run(process.execPath, [join(vendored, 'check.mjs'), '--force'], trees[0]);
  assert.equal(forced.status, 1);
  for (const line of [
    'src/a.ts:2: comment not allowed: // regex',
    'cmd/main.go:5: comment not allowed: // go:wasmimport env g',
    'go.mod:5: comment not allowed: // why',
    '.github/workflows/bad.yml:6: comment not allowed: # bump this by hand',
    'data.json:1: comment not allowed: $comment',
    'AGENTS.md: documentation file is not allowed on the no-comment tree',
  ]) {
    assert.ok(forced.stderr.includes(`${line}\n`), `${line}\n${forced.stderr}`);
  }
  assert.ok(!forced.stderr.includes('wasmimport env f'), forced.stderr);
  assert.ok(!forced.stderr.includes('// indirect'), forced.stderr);
  assert.equal(compared, 24);
});

test(`slicc-lint-comments passes and fails the same trees with the checker at ${sha.slice(0, 7)}`, () => {
  for (const [files, status] of [
    [dirty, 1],
    [clean, 0],
  ]) {
    const dir = tree(files);
    const theirs = run('sh', [join(upstream, 'slicc-lint-comments.sh')], dir);
    const ours = run('sh', [wrapper], dir);
    assert.deepEqual(ours, theirs);
    assert.equal(ours.status, status, ours.stderr);
  }
});

test('slicc-lint-comments runs offline, reading nothing from the network', () => {
  const shims = join(scratch, 'offline');
  mkdirSync(shims, { recursive: true });
  for (const tool of ['curl', 'wget']) {
    writeFileSync(join(shims, tool), `#!/bin/sh\necho "${tool} $*" >&2\nexit 7\n`);
    chmodSync(join(shims, tool), 0o755);
  }
  const env = {
    ...process.env,
    PATH: `${shims}${delimiter}${process.env.PATH}`,
    HTTPS_PROXY: 'http://127.0.0.1:9',
    HTTP_PROXY: 'http://127.0.0.1:9',
  };
  const dir = tree(clean);
  const ours = run('sh', [wrapper], dir, env);
  assert.equal(ours.status, 0, ours.stderr);
  assert.match(ours.stdout, /^slicc-lint-comments: PASS /);
  assert.equal(ours.stderr, '');
  const linked = join(dir, 'node_modules', '.bin');
  mkdirSync(linked, { recursive: true });
  symlinkSync(wrapper, join(linked, 'slicc-lint-comments'));
  const viaBin = run('sh', [join(linked, 'slicc-lint-comments')], dir, env);
  assert.deepEqual(viaBin, ours);
});
