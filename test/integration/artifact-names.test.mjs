import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { launch, namespace } from '../../harness/chrome.mjs';
import { slug as exported } from '../../harness/index.mjs';
import { NAME_MAX, names, RECORDED, slug } from '../../harness/util.mjs';

const scratch = await mkdtemp(join(tmpdir(), 'slicc-artifact-names-'));
after(() => rm(scratch, { recursive: true, force: true }));

const bytes = (text) => Buffer.byteLength(text);
const words = (count, last) => `${'Long words '.repeat(count)}${last}`;
const file = '/repo/test/integration/harness.test.mjs';

async function materialize({ suite, test: name, recording }) {
  const dir = join(scratch, 'artifacts', suite, name);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'console.log'), '');
  await mkdir(join(scratch, 'coverage'), { recursive: true });
  await writeFile(join(scratch, 'coverage', `${recording}${RECORDED}`), '[]');
}

test('names that fit keep the slug they always had', () => {
  assert.equal(exported, slug);
  assert.equal(slug('  Hello, World!  '), 'hello-world');
  const short = 'profiles the page, its dedicated and nested workers, and a shared worker';
  assert.deepEqual(names({ name: short, filePath: file }), {
    suite: 'harness',
    test: 'profiles-the-page-its-dedicated-and-nested-workers-and-a-shared-worker',
    recording: 'harness-profiles-the-page-its-dedicated-and-nested-workers-and-a-shared-worker',
  });
  assert.deepEqual(names({ name: 'No file' }), {
    suite: 'test',
    test: 'no-file',
    recording: 'test-no-file',
  });
});

test('the longest component that fits stays byte-identical', () => {
  const dir = 'a'.repeat(NAME_MAX);
  assert.equal(slug(dir), dir);
  const room = NAME_MAX - RECORDED.length - 'harness-'.length;
  const fits = names({ name: 'b'.repeat(room), filePath: file });
  assert.equal(fits.recording, `harness-${'b'.repeat(room)}`);
  assert.equal(bytes(`${fits.recording}${RECORDED}`), NAME_MAX);
});

test('a long test name is bounded, unique, deterministic and opens on disk', async () => {
  const first = words(26, 'first');
  const second = words(26, 'second');
  assert.equal(bytes(first), 291);
  const a = names({ name: first, filePath: file });
  const b = names({ name: second, filePath: file });
  for (const named of [a, b]) {
    assert.ok(bytes(named.test) <= NAME_MAX, named.test);
    assert.ok(bytes(`${named.recording}${RECORDED}`) <= NAME_MAX, named.recording);
    assert.match(named.test, /^long-words-long-words-.*-[0-9a-f]{10}$/);
    assert.match(named.recording, /^harness-long-words-.*-[0-9a-f]{10}$/);
    assert.doesNotMatch(named.test, /--/);
    await materialize(named);
  }
  assert.notEqual(a.test, b.test);
  assert.notEqual(a.recording, b.recording);
  assert.deepEqual(names({ name: first, filePath: file }), a);
  assert.equal(slug(first), a.test);
});

test('names that differ only past the cut, or only in case and punctuation, stay apart', () => {
  const base = 'x'.repeat(300);
  assert.notEqual(slug(`${base} one`), slug(`${base} two`));
  assert.notEqual(slug(`${base} One`), slug(`${base} one`));
  const longSuite = `/repo/${'s'.repeat(245)}.test.mjs`;
  const one = names({ name: 'same test', filePath: longSuite });
  const two = names({ name: 'same test!', filePath: longSuite });
  assert.equal(one.test, two.test);
  assert.notEqual(one.recording, two.recording);
  assert.ok(bytes(`${one.recording}${RECORDED}`) <= NAME_MAX);
});

test('a launch name is slugged, and one with no letter or digit, or no string, is refused before Chrome starts', async () => {
  assert.equal(namespace(undefined), '');
  assert.equal(namespace('Guest Browser'), 'guest-browser/');
  const refused = [
    ['', '""'],
    ['--', '"--"'],
    ['!!!', '"!!!"'],
    [42, '42'],
    [null, 'null'],
    [Symbol('x'), 'Symbol(x)'],
  ];
  for (const [name, shown] of refused) {
    const message = `launch: name must be a string with a letter or digit, got ${shown}`;
    assert.throws(() => namespace(name), { name: 'TypeError', message });
    await assert.rejects(launch({ name, executable: join(scratch, 'no-chrome') }), {
      name: 'TypeError',
      message,
    });
  }
});
