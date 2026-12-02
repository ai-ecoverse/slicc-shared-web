#!/usr/bin/env node
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { access, mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import process, { arch, argv, env, platform, stderr, stdout } from 'node:process';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const VERSION = '0.27.0';
const FRAMES = 40;
const ATTEMPTS = 5;
const BACKOFF = 1000;
const TIMEOUT = 30000;
const BUDGET = 90000;
const builds = {
  'linux-x64': [
    'x86_64-unknown-linux-gnu',
    '0020324c54cc359596e927ee907204f4c8d4da6718765536edcabaa1622122ad',
  ],
  'linux-x64-musl': [
    'x86_64-unknown-linux-musl',
    'bfaf97804965c87155b91765f4042440a38bb002f20a62fc4da9b6b6bcb20faf',
  ],
  'darwin-arm64': [
    'aarch64-apple-darwin',
    '5fcd4d25a5b0bbdc8faac6f4f81629bc67483c3eb458b86a8304733a7c6a2ca9',
  ],
  'darwin-x64': [
    'x86_64-apple-darwin',
    '801fa500d159fe474260ef1aad80706bed822434aced7fdb21c1b2c7a06afe6f',
  ],
};

function host() {
  const musl = platform === 'linux' && !process.report.getReport().header.glibcVersionRuntime;
  return `${platform}-${arch}${musl ? '-musl' : ''}`;
}

const exists = (file) =>
  access(file).then(
    () => true,
    () => false
  );

const permanent = (status) => status >= 400 && status < 500 && ![408, 425, 429].includes(status);

async function detail(response) {
  const text = await response.text().catch(() => '');
  const short = text
    .replace(/[^ -~]+/g, ' ')
    .trim()
    .slice(0, 100);
  const from = response.redirected ? ` from ${new URL(response.url).host}` : '';
  return `HTTP ${response.status}${from}${short ? ` (${short})` : ''}`;
}

function failure(error, ms) {
  if (error.name === 'TimeoutError') return `timed out after ${ms} ms`;
  const cause = error.cause?.code ?? error.cause?.message;
  return cause ? `${error.message} (${cause})` : error.message;
}

async function attempt(url, fetcher, ms) {
  try {
    const response = await fetcher(url, { signal: AbortSignal.timeout(ms) });
    if (response.ok) return { archive: Buffer.from(await response.arrayBuffer()) };
    return { last: await detail(response), stop: permanent(response.status) };
  } catch (error) {
    return { last: failure(error, ms) };
  }
}

export async function download(
  url,
  { fetcher = fetch, wait = sleep, attempts = ATTEMPTS, timeout = TIMEOUT, budget = BUDGET } = {}
) {
  const deadline = Date.now() + budget;
  let tries = 0;
  for (;;) {
    tries += 1;
    const ms = Math.max(1, Math.min(timeout, deadline - Date.now()));
    const { archive, last, stop } = await attempt(url, fetcher, ms);
    if (archive) return archive;
    const pause = Math.min(BACKOFF * 2 ** (tries - 1), deadline - Date.now());
    if (stop || tries >= attempts || pause <= 0) {
      throw new Error(`${url}: ${last} after ${tries} attempt${tries === 1 ? '' : 's'}`);
    }
    await wait(pause);
  }
}

async function install(archive, dir, folder) {
  await mkdir(dir, { recursive: true });
  const staging = await mkdtemp(join(dir, '.download-'));
  try {
    await writeFile(join(staging, 'archive.tar.xz'), archive);
    await run('tar', ['-xJf', join(staging, 'archive.tar.xz'), '-C', staging]);
    await access(join(staging, folder, 'minidump-stackwalk'));
    const final = join(dir, folder);
    const moved = await rename(join(staging, folder), final).then(
      () => true,
      () => false
    );
    if (!moved && !(await exists(join(final, 'minidump-stackwalk')))) {
      await rm(final, { recursive: true, force: true });
      await rename(join(staging, folder), final);
    }
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

export async function stackwalk({
  build = builds[host()],
  cache = join(env.XDG_CACHE_HOME ?? join(homedir(), '.cache'), 'slicc-minidump', VERSION),
  url,
  ...options
} = {}) {
  if (!build) throw new Error(`no minidump-stackwalk ${VERSION} build for ${host()}`);
  const [target, sha256] = build;
  const folder = `minidump-stackwalk-${target}`;
  const binary = join(cache, folder, 'minidump-stackwalk');
  if (await exists(binary)) return binary;
  const source =
    url ??
    `https://github.com/rust-minidump/rust-minidump/releases/download/v${VERSION}/${folder}.tar.xz`;
  const archive = await download(source, options);
  const digest = createHash('sha256').update(archive).digest('hex');
  if (digest !== sha256) throw new Error(`${source}: sha256 ${digest}, expected ${sha256}`);
  await install(archive, cache, folder);
  return binary;
}

function annotations(dump) {
  const pattern =
    /^\s*(?:simple_annotations|module_list\[\d+\]\.annotation_objects)\["([^"]+)"\] = (.*)$/;
  return dump
    .split('\n')
    .map((line) => line.match(pattern))
    .filter((match) => match && !/^(switch-|variations$)/.test(match[1]))
    .map(([, key, value]) => `  ${key} = ${value}`);
}

function frame({ frame: n, module, module_offset, offset, function: fn, trust }) {
  const where = module ? `${module} + ${module_offset}` : offset;
  const named = fn ? ` ${fn}` : '';
  return `${String(n).padStart(4)}  ${where}${named}  (${trust})`;
}

function report(walked, dump) {
  const { crash_info: crash, crashing_thread: thread, modules, system_info: system } = walked;
  const top = thread?.frames?.[0];
  return [
    `crash: ${crash?.type ?? 'none'} at ${crash?.address ?? '?'}`,
    `faulting: ${top ? frame(top).trim() : 'no crashing thread'}`,
    `instruction: ${crash?.instruction ?? '?'}`,
    `system: ${system?.os} ${system?.os_ver} ${system?.cpu_arch}, ${walked.process_uptime ?? '?'} s up`,
    'annotations:',
    ...annotations(dump),
    `thread ${crash?.crashing_thread} ${thread?.thread_name ?? ''} (${thread?.frame_count ?? 0} frames):`,
    ...(thread?.frames ?? []).slice(0, FRAMES).map(frame),
    'modules:',
    ...(modules ?? []).map(
      ({ base_addr, end_addr, filename, code_id }) =>
        `  ${base_addr}-${end_addr}  ${filename}  ${code_id ?? ''}`
    ),
    '',
  ].join('\n');
}

async function describe(binary, file) {
  const options = { maxBuffer: 256 * 1024 * 1024 };
  const [json, dump] = await Promise.all([
    run(binary, ['--json', file], options),
    run(binary, ['--dump', file], options),
  ]);
  return report(JSON.parse(json.stdout), dump.stdout);
}

async function main(files) {
  if (files.length === 0) {
    stderr.write('usage: slicc-minidump <file.dmp>...\n');
    return 2;
  }
  const binary = await stackwalk();
  for (const file of files) stdout.write(`== ${file}\n${await describe(binary, file)}\n`);
  return 0;
}

if (argv[1] && realpathSync(argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(argv.slice(2)).catch((error) => {
    stderr.write(`slicc-minidump: ${error.message}\n`);
    return 1;
  });
}
