import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { cwd } from 'node:process';
import { pathToFileURL } from 'node:url';

export const TIMED_OUT = Symbol('timed out');
export const NAME_MAX = 255;
export const RECORDED = '.json';

const project = pathToFileURL(`${cwd()}/`);

export const artifacts = new URL('artifacts/', project);
export const cache = new URL('node_modules/.cache/slicc-harness/', project);
export const raw = new URL('coverage/', cache);
export const samples = new URL('hotspots/', cache);

export function ignore() {
  return null;
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function bounded(promise, label, ms = 10000) {
  let timer;
  const expired = new Promise((resolve) => {
    timer = setTimeout(resolve, ms, TIMED_OUT);
  });
  const result = await Promise.race([promise, expired]).finally(() => clearTimeout(timer));
  if (result === TIMED_OUT) console.warn(`chrome: ${label} took over ${ms} ms, moving on`);
  return result;
}

function words(text) {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

function fit(name, key, reserve = 0) {
  const room = NAME_MAX - reserve;
  if (name.length <= room) return name;
  const hash = createHash('sha256').update(key).digest('hex').slice(0, 10);
  return `${name.slice(0, room - hash.length - 1).replace(/-+$/, '')}-${hash}`;
}

export function slug(text) {
  return fit(words(text), text);
}

export function names(t) {
  const suite = slug(basename(t.filePath ?? 'test', '.test.mjs'));
  const recording = fit(`${suite}-${words(t.name)}`, `${suite}\0${t.name}`, RECORDED.length);
  return { suite, test: slug(t.name), recording };
}

function created(error) {
  if (error.code === 'EEXIST') return false;
  throw error;
}

export async function keep(dir, name, body) {
  await mkdir(dir, { recursive: true });
  for (let n = 1; ; n += 1) {
    const file = n === 1 ? name : fit(`${name}-${n}`, `${name}\0${n}`, RECORDED.length);
    const url = new URL(`${file}${RECORDED}`, dir);
    if (await writeFile(url, body, { flag: 'wx' }).then(() => true, created)) return file;
  }
}
