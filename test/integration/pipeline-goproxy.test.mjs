import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { crc32 } from 'node:zlib';

const root = fileURLToPath(new URL('../..', import.meta.url));
const text = readFileSync(join(root, '.github/workflows/pipeline.yml'), 'utf8');
const hasGo = spawnSync('go', ['version'], { encoding: 'utf8' }).status === 0;
const goTest = (name, fn) => test(name, { skip: hasGo ? false : 'no go on PATH' }, fn);

const workflowEnv = () => {
  const body = /\nenv:\n((?: {2}.*\n)+)/.exec(text)?.[1] ?? '';
  return Object.fromEntries(
    body
      .split('\n')
      .map((line) => /^ {2}([A-Z_]+): (.*)$/.exec(line))
      .filter(Boolean)
      .map((match) => [match[1], match[2]])
  );
};

const pipelineDefault = () => {
  const value = workflowEnv().GOPROXY;
  assert.ok(value, 'the workflow env sets GOPROXY');
  const match = /^\$\{\{ vars\.GOPROXY \|\| '([^']+)' \}\}$/.exec(value);
  assert.ok(match, `GOPROXY keeps a caller's vars.GOPROXY: ${value}`);
  return match[1];
};

const path = 'example.test/m';
const version = 'v1.0.0';
const mod = `module ${path}\n\ngo 1.21\n`;
const source = 'package m\n\nconst Answer = 42\n';

function zip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, content] of entries) {
    const data = Buffer.from(content);
    const file = Buffer.from(name);
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x21, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(file.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x21, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(file.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, file, data);
    centrals.push(central, file);
    offset += local.length + file.length + data.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

const sha256 = (data) => createHash('sha256').update(data).digest();

function hash1(entries) {
  const lines = [...entries]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([name, content]) => `${sha256(Buffer.from(content)).toString('hex')}  ${name}\n`)
    .join('');
  return `h1:${sha256(Buffer.from(lines)).toString('base64')}`;
}

const prefix = `${path}@${version}/`;
const files = [
  [`${prefix}go.mod`, mod],
  [`${prefix}m.go`, source],
];
const good = zip(files);
const tampered = zip([files[0], [files[1][0], source.replace('42', '43')]]);
const goSum = `${path} ${version} ${hash1(files)}\n${path} ${version}/go.mod ${hash1([['go.mod', mod]])}\n`;

let dir;
let flaky;
let flakyURL;
const zipRequests = [];

function fileProxy(name, body) {
  const at = join(dir, name, path, '@v');
  mkdirSync(at, { recursive: true });
  writeFileSync(join(at, 'list'), `${version}\n`);
  writeFileSync(
    join(at, `${version}.info`),
    JSON.stringify({ Version: version, Time: '2026-01-01T00:00:00Z' })
  );
  writeFileSync(join(at, `${version}.mod`), mod);
  writeFileSync(join(at, `${version}.zip`), body);
  return pathToFileURL(join(dir, name)).href;
}

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'goproxy-'));
  flaky = createServer((req, res) => {
    if (req.url === `/${path}/@v/${version}.mod`) return res.end(mod);
    if (req.url === `/${path}/@v/${version}.info`)
      return res.end(JSON.stringify({ Version: version }));
    if (req.url === `/${path}/@v/${version}.zip`) {
      zipRequests.push(req.url);
      res.writeHead(200, { 'content-type': 'application/zip', 'content-length': good.length });
      res.write(good.subarray(0, good.length >> 1));
      return setImmediate(() => res.socket.destroy());
    }
    res.statusCode = 404;
    res.end('not found');
  });
  await new Promise((resolve) => flaky.listen(0, '127.0.0.1', resolve));
  flakyURL = `http://127.0.0.1:${flaky.address().port}`;
});

after(async () => {
  await new Promise((resolve) => flaky.close(resolve));
  if (dir) spawnSync('chmod', ['-R', 'u+w', dir]);
  if (dir) rmSync(dir, { recursive: true, force: true });
});

function goEnv(home, extra) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GO/.test(key)));
  return {
    ...env,
    GOENV: 'off',
    GOTOOLCHAIN: 'local',
    GOFLAGS: '-modcacherw',
    GOPATH: join(home, 'gopath'),
    GOMODCACHE: join(home, 'mod'),
    GOCACHE: join(home, 'cache'),
    ...extra,
  };
}

function run(command, args, options) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

async function download(name, goproxy) {
  const home = join(dir, name);
  const app = join(home, 'app');
  mkdirSync(app, { recursive: true });
  writeFileSync(join(app, 'go.mod'), `module app\n\ngo 1.21\n\nrequire ${path} ${version}\n`);
  writeFileSync(join(app, 'go.sum'), goSum);
  const result = await run('go', ['mod', 'download', path], {
    cwd: app,
    env: goEnv(home, { GOPROXY: goproxy }),
  });
  return { ...result, extracted: existsSync(join(home, 'mod', prefix, 'm.go')) };
}

const local = (goproxy, next) =>
  goproxy.replace('https://proxy.golang.org', flakyURL).replace(/(^|[,|])direct$/, `$1${next}`);

test('every job gets a GOPROXY that falls back on any error, and a caller variable replaces it', () => {
  const entries = pipelineDefault().split(/([,|])/);
  assert.deepEqual(entries, ['https://proxy.golang.org', '|', 'direct']);
});

test('the pipeline weakens no checksum or proxy setting of Go', () => {
  assert.doesNotMatch(
    text,
    /\b(GOSUMDB|GONOSUMDB|GONOSUMCHECK|GOINSECURE|GOPRIVATE|GONOPROXY|GOVCS|GOFLAGS)\b/
  );
  assert.equal(text.match(/\bGOPROXY\b/g).length, 2);
});

goTest(
  "Go's default separator gives up when the proxy resets a zip download; the pipeline's falls through",
  async () => {
    const next = fileProxy('good', good);
    const comma = await download('comma', local('https://proxy.golang.org,direct', next));
    assert.notEqual(comma.status, 0, comma.stderr);
    assert.match(comma.stderr, new RegExp(`${flakyURL}/${path}/@v/${version}\\.zip`));
    assert.equal(comma.extracted, false);
    zipRequests.length = 0;
    const pipe = await download('pipe', local(pipelineDefault(), next));
    assert.equal(pipe.status, 0, pipe.stderr);
    assert.equal(pipe.extracted, true);
    assert.equal(zipRequests.length, 1);
  }
);

goTest('what the fallback fetches is still checked against go.sum', async () => {
  const next = fileProxy('tampered', tampered);
  const pipe = await download('verify', local(pipelineDefault(), next));
  assert.notEqual(pipe.status, 0);
  assert.match(pipe.stderr, /checksum mismatch/);
  assert.equal(pipe.extracted, false);
});

goTest("go reads the pipeline's GOPROXY, and a command that sets its own keeps it", () => {
  const value = pipelineDefault();
  const home = join(dir, 'env');
  mkdirSync(home, { recursive: true });
  const env = goEnv(home, { GOPROXY: value });
  const inherited = spawnSync('bash', ['-eo', 'pipefail', '-c', 'go env GOPROXY'], {
    env,
    encoding: 'utf8',
  });
  assert.equal(inherited.stdout.trim(), value);
  const own = spawnSync(
    'bash',
    ['-eo', 'pipefail', '-c', 'export GOPROXY=https://goproxy.example; go env GOPROXY'],
    {
      env,
      encoding: 'utf8',
    }
  );
  assert.equal(own.stdout.trim(), 'https://goproxy.example');
});
