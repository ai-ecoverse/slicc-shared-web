import { execFile, spawn } from 'node:child_process';
import { rmSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { getPriority, setPriority, tmpdir } from 'node:os';
import { join } from 'node:path';
import { env as inherited, platform as os } from 'node:process';
import { promisify } from 'node:util';
import { executablePath, explicit } from './browser.mjs';
import { cdn } from './cdn.mjs';
import { CRASHED, connect, pipe, SEND_TIMEOUT } from './cdp.mjs';
import { screenFor } from './display.mjs';
import { crashpad, DUMPS } from './dumps.mjs';
import {
  builtinWanted,
  exclusive,
  extensionSource,
  install,
  installBuiltin,
  unpacked,
} from './extensions.mjs';
import { page } from './page.mjs';
import { autoAttach, breakpoints, recorder, unpaused } from './recorder.mjs';
import { serve } from './server.mjs';
import { artifacts, bounded, ignore, names, sleep, slug, TIMED_OUT } from './util.mjs';

export const flags = [
  '--remote-debugging-port=0',
  '--remote-debugging-pipe',
  '--allow-pre-commit-input',
  '--no-first-run',
  '--no-default-browser-check',
  '--no-sandbox',
  '--use-mock-keychain',
  '--password-store=basic',
  '--disable-extensions',
  '--disable-component-extensions-with-background-pages',
  '--disable-background-timer-throttling',
  '--disable-backgrounding-occluded-windows',
  '--disable-renderer-backgrounding',
  '--hide-scrollbars',
  '--mute-audio',
  '--window-size=1280,800',
];

export const unrealistic = [
  '--disable-background-timer-throttling',
  '--disable-backgrounding-occluded-windows',
  '--disable-renderer-backgrounding',
];

export function headlessByDefault(env = inherited) {
  if (env.SLICC_HEADLESS === '1') return true;
  if (env.SLICC_HEADLESS === '0') return false;
  return !env.CI || env.CI === 'false' || env.CI === '0';
}

export const NICE = 10;

export function niceByDefault(env = inherited) {
  if (env.SLICC_NICE === '1') return true;
  if (env.SLICC_NICE === '0') return false;
  return !env.CI || env.CI === 'false' || env.CI === '0';
}

export function lower(pid, nice = NICE) {
  try {
    setPriority(pid, Math.max(getPriority(pid), nice));
    return true;
  } catch {
    return false;
  }
}

export const SOFTWARE_WEBGL = [
  '--use-gl=angle',
  '--use-angle=swiftshader-webgl',
  '--enable-unsafe-swiftshader',
];

export function modeFlags(headless, platform = os) {
  if (platform === 'linux')
    return headless ? ['--headless=new', ...SOFTWARE_WEBGL] : [...SOFTWARE_WEBGL];
  return headless ? ['--headless=new'] : ['--enable-unsafe-swiftshader'];
}

export function commandLine(
  profile,
  extensions = [],
  extra = [],
  realistic = false,
  builtin = false,
  headless = headlessByDefault(),
  platform = os
) {
  const loaded = builtin || extensions.length > 0;
  const dropped = new Set([
    ...(loaded ? ['--disable-extensions'] : []),
    ...(realistic ? unrealistic : []),
  ]);
  const base = flags.filter((flag) => !dropped.has(flag));
  const load = loaded ? ['--enable-unsafe-extension-debugging'] : [];
  const mode = modeFlags(headless && !realistic, platform);
  return [...mode, ...base, ...load, ...extra, `--user-data-dir=${profile}`, 'about:blank'];
}

export const KEPT = 200;

export function lines(stream, kept = KEPT) {
  const last = [];
  let partial = '';
  let total = 0;
  stream.setEncoding('utf8');
  stream.on('data', (chunk) => {
    const split = `${partial}${chunk}`.split('\n');
    partial = split.pop();
    total += split.length;
    last.push(...split);
    last.splice(0, last.length - kept);
  });
  return {
    get total() {
      return total;
    },
    since: (mark) => last.slice(Math.max(0, last.length - (total - mark))),
    tail: (n = 5) => last.slice(-n),
  };
}

export function exitOf(code, signal) {
  return signal ? `browser exited with ${signal}` : `browser exited with code ${code}`;
}

export const STARTUP = { quiet: 60000, limit: 180000 };

const seconds = (ms) => `${Math.round(ms / 100) / 10} s`;

export function unstarted(why, stderr) {
  const said = stderr.tail(KEPT).join('\n').trim();
  return new Error(`${why}\n${said ? `it printed:\n${said}` : 'it printed nothing'}`);
}

function listening(child, stderr, exited, { quiet, limit }) {
  const began = Date.now();
  const line = 'no "DevTools listening on" line';
  return new Promise((resolve, reject) => {
    let silence = null;
    let outer = null;
    const settle = (fn, value) => {
      clearTimeout(silence);
      clearTimeout(outer);
      fn(value);
    };
    const hush = () => {
      const why = `browser printed ${line} in ${seconds(Date.now() - began)}, and nothing for ${seconds(quiet)}`;
      settle(reject, unstarted(why, stderr));
    };
    outer = setTimeout(
      () => settle(reject, unstarted(`browser printed ${line} in ${seconds(limit)}`, stderr)),
      limit
    );
    silence = setTimeout(hush, quiet);
    child.stderr.on('data', () => {
      clearTimeout(silence);
      silence = setTimeout(hush, quiet);
      const match = stderr
        .tail(KEPT)
        .join('\n')
        .match(/DevTools listening on (ws:\/\/\S+)/);
      if (match) settle(resolve, match[1]);
    });
    child.once('error', (error) => settle(reject, error));
    void exited.then((reason) =>
      settle(reject, new Error(`${reason}\n${stderr.tail(KEPT).join('\n')}`))
    );
  });
}

export async function start(
  profile,
  args = commandLine(profile),
  executable = undefined,
  env = inherited,
  nice = false,
  startup = STARTUP
) {
  const path = executable ?? (await executablePath({ env }));
  const child = spawn(path, args, {
    env,
    detached: true,
    stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'],
  });
  if (nice && child.pid > 0) lower(child.pid);
  const stderr = lines(child.stderr);
  const drained = new Promise((resolve) => child.stderr.once('close', resolve));
  const exited = new Promise((resolve) => {
    child.once('exit', (code, signal) => {
      const reason = exitOf(code, signal);
      void Promise.race([drained, sleep(1000)]).then(() => resolve(reason));
    });
  });
  const exit = new Promise((resolve) => {
    child.once('exit', (code, signal) => resolve(Object.freeze({ pid: child.pid, code, signal })));
  });
  const url = await listening(child, stderr, exited, startup).catch(async (error) => {
    if (child.pid > 0) {
      kill(child);
      await bounded(exited, 'exit after SIGKILL', WAITS.kill);
    }
    throw error;
  });
  return { child, url, exited, stderr, exit };
}

export function died(child) {
  if (child.signalCode) return child.signalCode !== 'SIGKILL';
  return (child.exitCode ?? 0) !== 0;
}

export const WAITS = { close: 10000, exit: 10000, kill: 5000 };

export async function abandon(held, error) {
  const { child, cdp, screen, untrack, server, dirs } = held;
  if (cdp) await stop(cdp, child);
  if (child) kill(child);
  await screen?.close();
  untrack?.();
  const removing = dirs.map((dir) => rm(dir, { recursive: true, force: true }));
  await Promise.allSettled([...removing, server?.close()]);
  throw error;
}

export async function leftover(dirs, screen, running = false) {
  const present = running
    ? dirs
    : await Promise.all(dirs.map((dir) => lstat(dir).then(() => dir, ignore)));
  const xvfb = screen.child;
  const up = xvfb && xvfb.exitCode === null && xvfb.signalCode === null;
  return { dirs: Object.freeze(present.filter(Boolean)), display: up ? screen.env.DISPLAY : null };
}

export async function stop(cdp, child, waits = WAITS) {
  const gone = () => child.exitCode !== null || child.signalCode !== null;
  const exited = new Promise((resolve) => child.once('exit', resolve));
  await bounded(cdp.send('Browser.close').catch(ignore), 'Browser.close', waits.close);
  cdp.close();
  if (gone() || (await bounded(exited, 'exit', waits.exit)) !== TIMED_OUT || gone()) return;
  kill(child);
  if (gone() || (await bounded(exited, 'exit after SIGKILL', waits.kill)) !== TIMED_OUT) return;
  if (!gone()) console.warn(`chrome: pid ${child.pid} still runs after SIGKILL, moving on`);
}

export const PREFIX = 'slicc-harness-';
export const DAY = 24 * 60 * 60 * 1000;
export const GRACE = 60 * 1000;

const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
const running = new Set();

export function kill(child) {
  if (child.pid > 0 && child.spawnargs?.length) {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {}
  }
  if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
}

function remove(entries) {
  for (const { paths } of entries) {
    for (const path of paths) rmSync(path, { recursive: true, force: true });
  }
}

function reap() {
  const entries = [...running];
  for (const { children } of entries) children.forEach(kill);
  remove(entries);
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
  remove(entries);
  running.clear();
  unhook();
}

function reraise(signal) {
  reap();
  process.kill(process.pid, signal);
}

function hook() {
  process.on('exit', reap);
  for (const signal of signals) process.on(signal, reraise);
}

function unhook() {
  process.off('exit', reap);
  for (const signal of signals) process.off(signal, reraise);
}

export function watchdog(pid) {
  const dog = spawn('sh', ['-c', 'read -r _; kill -9 -"$0" "$0" 2>/dev/null', String(pid)], {
    detached: true,
    stdio: ['pipe', 'ignore', 'ignore'],
  });
  dog.on('error', ignore);
  dog.stdin.on('error', ignore);
  return dog;
}

export function track(child, paths, others = []) {
  const dogs = [child, ...others].map((tracked) => watchdog(tracked.pid));
  const entry = { children: [child, ...others, ...dogs], paths };
  if (running.size === 0) hook();
  running.add(entry);
  return () => {
    running.delete(entry);
    if (running.size === 0) unhook();
    for (const dog of dogs) kill(dog);
  };
}

export async function commandLines() {
  const { stdout } = await promisify(execFile)('ps', ['axww', '-o', 'args='], {
    maxBuffer: 64 * 1024 * 1024,
  });
  return stdout.split('\n').map((line) => `${line} `);
}

export async function prune(dir = tmpdir(), grace = GRACE) {
  const lines = await commandLines().catch(ignore);
  const used = (path) => lines.some((line) => line.includes(`--user-data-dir=${path} `));
  const held = (name) => lines.some((line) => line.includes(`${name} `));
  const busy = (name, path) => (name.startsWith(PREFIX) ? used(path) : held(name));
  const names = await readdir(dir).catch(() => []);
  const now = Date.now();
  const removing = names
    .filter((name) => name.startsWith(PREFIX) || name.startsWith(DUMPS))
    .map(async (name) => {
      const path = join(dir, name);
      const info = await lstat(path).catch(ignore);
      if (!info?.isDirectory()) return;
      const age = now - info.mtimeMs;
      const orphaned = lines !== null && age > grace && !busy(name, path);
      if (age > DAY || orphaned) await rm(path, { recursive: true, force: true }).catch(ignore);
    });
  await Promise.all(removing);
}

let pruning = null;

const claimed = new Map();

export function namespace(name) {
  if (name === undefined) return '';
  const label = typeof name === 'string' ? slug(name) : '';
  if (label === '') {
    const shown = typeof name === 'string' ? JSON.stringify(name) : String(name);
    throw new TypeError(`launch: name must be a string with a letter or digit, got ${shown}`);
  }
  return `${label}/`;
}

export function place(base, owner, claims = claimed) {
  let dir = base;
  for (let n = 2; (claims.get(dir.href) ?? owner) !== owner; n += 1) {
    dir = new URL(`browser-${n}/`, base);
  }
  claims.set(dir.href, owner);
  return dir;
}

export const WAIT = 10000;

function closedBy(what) {
  return new Error(
    `${what}: the suite closed this browser with close() before this call; a top-level after() runs as soon as the tests registered so far have ended, so one that closes the browser ahead of a top-level await closes it before the tests after that await`
  );
}

export function unguarded(cdp, refused = () => false) {
  const listeners = new Set();
  let events = null;
  cdp.on((message) => {
    if (message.method === undefined) return;
    events?.push(message);
    for (const listener of listeners) {
      try {
        listener(message);
      } catch (error) {
        queueMicrotask(() => {
          throw error;
        });
      }
    }
  });
  const off = (listener) => listeners.delete(listener);
  const on = (listener) => {
    listeners.add(listener);
    return () => off(listener);
  };
  return {
    send: (method, params = {}, sessionId = undefined, ms = SEND_TIMEOUT) =>
      refused() ? Promise.reject(closedBy(method)) : cdp.send(method, params, sessionId, ms),
    on,
    off,
    get events() {
      events ??= [];
      return events;
    },
    waitEvent(match, ...rest) {
      const method = typeof match === 'string' ? match : undefined;
      const named = method && (rest.length > 1 || typeof rest[0] === 'function');
      const [predicate, ms = WAIT] = method ? (named ? rest : [null, ...rest]) : [match, ...rest];
      const wanted = (event) =>
        (!method || event.method === method) && (!predicate || predicate(event));
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          off(listener);
          reject(new Error(`waitEvent ${method ?? 'predicate'}: no event in ${ms} ms`));
        }, ms);
        const settle = (fn, value) => {
          clearTimeout(timer);
          off(listener);
          fn(value);
        };
        const listener = (event) => {
          try {
            if (wanted(event)) settle(resolve, event);
          } catch (error) {
            settle(reject, error);
          }
        };
        on(listener);
      });
    },
  };
}

async function boot(held, options) {
  const { found, browser, builtin, coverage, exits, intercept, args, profile } = options;
  const { realistic, headless, nice, focused } = options;
  const server = await serve(options);
  held.server = server;
  const fromExtension = extensionSource(found);
  const files = { ...server, source: (href) => server.source(href) ?? fromExtension(href) };
  const userData = await mkdtemp(join(tmpdir(), PREFIX));
  held.dirs.push(userData);
  const dumps = await crashpad();
  held.dirs.push(dumps.dir);
  const loaded = [...found.values()].map((root) => root.slice(0, -1));
  const screen = await screenFor(!headless || realistic, dumps.env);
  held.screen = screen;
  const { child, exited, stderr, exit } = await start(
    userData,
    commandLine(userData, loaded, args, realistic, builtin, headless),
    browser,
    screen.env,
    nice
  );
  held.child = child;
  const untrack = track(child, [userData, dumps.dir], [screen.child].filter(Boolean));
  held.untrack = untrack;
  const cdp = await connect(pipe(child.stdio[3], child.stdio[4]), {
    exited,
    tail: () => stderr.tail().map((line) => `stderr: ${line}`),
  });
  held.cdp = cdp;
  const seen = { crashes: 0, stops: 0, visited: new Set() };
  cdp.on(({ method, params }) => {
    if (method === 'Target.targetCrashed') seen.crashes += 1;
    if (method === CRASHED) seen.stops += 1;
    if (method === 'Target.targetCreated' || method === 'Target.targetInfoChanged') {
      seen.visited.add(params.targetInfo.url);
    }
  });
  const record = recorder(cdp, files, {
    coverage,
    exits: await breakpoints(server, exits),
    profiling: profile,
    focused: focused && !realistic,
  });
  const remote = await cdn(cdp, intercept);
  const attaching = autoAttach({ coverage, profiling: profile });
  if (attaching.filter) cdp.on((event) => unpaused(cdp, event));
  await cdp.send('Target.setDiscoverTargets', { discover: true });
  await cdp.send('Target.setAutoAttach', attaching);
  const own = builtin ? await installBuiltin(cdp) : null;
  await install(cdp, found);
  await exclusive(cdp, [...(own ? [own.id] : []), ...found.keys()]);
  return {
    server,
    userData,
    dumps,
    screen,
    child,
    exit,
    stderr,
    untrack,
    cdp,
    seen,
    record,
    remote,
    own,
  };
}

export async function launch({
  roots,
  aliases,
  isolated,
  coverage,
  exits = {},
  intercept = [],
  extensions = [],
  extension = true,
  args = [],
  timeout,
  stallAfter,
  profile = inherited.SLICC_PROFILE === '1',
  realistic = false,
  focused = false,
  headless = headlessByDefault(),
  nice = niceByDefault(),
  persistent = false,
  executable,
  name,
} = {}) {
  const space = namespace(name);
  const owner = Symbol('launch');
  const builtin = builtinWanted(extension, inherited);
  const browser = executable === undefined ? await executablePath() : explicit(executable);
  pruning ??= prune();
  await pruning;
  const found = await unpacked(extensions);
  const shared = persistent || extensions.length > 0;
  const held = { dirs: [] };
  const booted = await boot(held, {
    roots,
    aliases,
    isolated,
    found,
    browser,
    builtin,
    coverage,
    exits,
    intercept,
    args,
    profile,
    realistic,
    focused,
    headless,
    nice,
  }).catch((error) => abandon(held, error));
  const { server, userData, dumps, screen, child, stderr, untrack, cdp, seen, record, remote } =
    booted;
  const { visited } = seen;
  let open = 0;
  let closed = false;
  let ended = null;
  let closing = null;
  void booted.exit.then((value) => {
    ended = value;
  });

  async function shut() {
    await stop(cdp, child);
    await screen.close();
    await rm(userData, { recursive: true, force: true });
    untrack();
    closed = true;
    if (open === 0) await dumps.remove();
    await server.close();
    const settled = ended;
    const left = await leftover([userData, dumps.dir], screen, settled === null);
    const { code = null, signal = null } = settled ?? {};
    return Object.freeze({ pid: child.pid, exited: settled !== null, code, signal, ...left });
  }

  async function tabs() {
    const { targetInfos } = await cdp.send('Target.getTargets');
    return targetInfos.filter(({ type }) => type === 'page').map(({ targetId }) => targetId);
  }

  async function sweep(before) {
    const added = (await tabs()).filter((targetId) => !before.has(targetId));
    const closing = added.map((targetId) => cdp.send('Target.closeTarget', { targetId }));
    await Promise.all(closing.map((sent) => sent.catch(ignore)));
  }

  async function wipe(pages) {
    const urls = [
      server.url,
      ...visited,
      ...pages.flatMap(({ responses }) => responses.map(({ url }) => url)),
    ];
    const origins = new Set(
      urls
        .map((url) => URL.parse(url))
        .filter((url) => url?.protocol === 'http:' || url?.protocol === 'https:')
        .map(({ origin }) => origin)
    );
    const { sessionId, targetId } = await record.open();
    const clearing = [...origins].map((origin) =>
      cdp.send('Storage.clearDataForOrigin', { origin, storageTypes: 'all' }, sessionId, 120000)
    );
    await Promise.all(clearing).finally(() =>
      cdp.send('Target.closeTarget', { targetId }).catch(ignore)
    );
  }

  async function finish(pages, browserContextId, dir, before, mark, counted) {
    const log = stderr.since(mark).map((line) => `${line}\n`);
    await writeFile(new URL('chrome-stderr.log', dir), log.join(''));
    if (seen.crashes > counted.crashes || died(child)) await dumps.keep(dir).catch(ignore);
    else if (seen.stops > counted.stops) await dumps.keep(dir, 0).catch(ignore);
    open -= 1;
    if (closed && open === 0) await dumps.remove();
    await bounded(Promise.all(pages.map((opened) => opened.probed())), 'probes', 30000);
    const shots = pages.map((opened, i) =>
      opened.screenshot(new URL(`tab-${i + 1}.png`, dir)).catch(ignore)
    );
    await Promise.all(shots);
    await record.end();
    for (const opened of pages) opened.dispose();
    remote.reset();
    const closing = shared
      ? sweep(before)
      : cdp.send('Target.disposeBrowserContext', { browserContextId });
    await bounded(closing.catch(ignore), 'dispose');
    if (persistent) await wipe(pages);
  }

  return {
    cdp: unguarded(cdp, () => closing !== null),
    url: server.url,
    pid: child.pid,
    exited: booted.exit,
    profile: userData,
    extension: booted.own,
    cdn: remote.state,
    requests: server.requests,
    overrides: server.overrides,
    async page(t) {
      if (closing !== null) throw closedBy(`page(${JSON.stringify(t.name)})`);
      const named = names(t);
      const dir = place(new URL(`${named.suite}/${named.test}/${space}`, artifacts), owner);
      await mkdir(dir, { recursive: true });
      const { browserContextId } = shared ? {} : await cdp.send('Target.createBrowserContext');
      const before = new Set(shared ? await tabs() : []);
      record.begin(browserContextId, dir, named.recording);
      server.requests.length = 0;
      visited.clear();
      server.overrides.clear();
      server.overridden.clear();
      const pages = [];
      const mark = stderr.total;
      const counted = { crashes: seen.crashes, stops: seen.stops };
      open += 1;
      t.after(() => finish(pages, browserContextId, dir, before, mark, counted));
      const tab = async () => {
        if (closing !== null) throw closedBy('tab()');
        const opened = page(cdp, await record.open(browserContextId), server, timeout, {
          stallAfter,
          stall: async (tag, png, pending) => {
            if (png) await writeFile(new URL(`${tag}.png`, dir), png).catch(ignore);
            await bounded(record.stall(dir, tag, pending), tag, 45000);
          },
        });
        pages.push(opened);
        return Object.assign(opened, { tab, dir });
      };
      return tab();
    },
    close() {
      closing ??= shut();
      return closing;
    },
  };
}
