import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';

const SCHEME = 'slicc-stub-import:';
const KEY = Symbol.for('slicc.stub-import');

export const BROWSER_GLOBALS = [
  'document',
  'localStorage',
  'sessionStorage',
  'window',
  'self',
  'customElements',
  'HTMLElement',
  'indexedDB',
  'caches',
  'BroadcastChannel',
  'Worker',
  'SharedWorker',
  'MutationObserver',
  'ResizeObserver',
];

export function importsOf(source) {
  const found = new Map();
  const add = (spec, name) => {
    if (!found.has(spec)) found.set(spec, new Set());
    if (name) found.get(spec).add(name);
  };
  const statement = /^import\s+([\s\S]*?)\s+from\s+['"]([^'"]+)['"]/gm;
  for (const [, clause, spec] of source.matchAll(statement)) {
    add(spec);
    const star = /\*\s+as\s+([\w$]+)/.exec(clause);
    if (star) {
      const name = star[1].replace(/\$/g, '\\$');
      for (const [, used] of source.matchAll(new RegExp(`(?<![\\w$.])${name}\\.([\\w$]+)`, 'g')))
        add(spec, used);
      const destructured = new RegExp(`\\{([^}]*)\\}\\s*=\\s*${name}(?![\\w$])`, 'g');
      for (const [, list] of source.matchAll(destructured))
        for (const part of list.split(',')) add(spec, part.trim().split(/\s*:\s*/)[0]);
    }
    const head = clause.replace(/\{[\s\S]*\}/, '').replace(/\*\s+as\s+[\w$]+/, '');
    if (/[\w$]/.test(head)) add(spec, 'default');
    const braces = /\{([\s\S]*)\}/.exec(clause);
    if (braces)
      for (const part of braces[1].split(',')) add(spec, part.trim().split(/\s+as\s+/)[0]);
  }
  return found;
}

export function stub(path = 'stub', fixed = {}) {
  const children = new Map();
  const child = (name) => {
    if (!children.has(name)) children.set(name, stub(`${path}.${name}`));
    return children.get(name);
  };
  return new Proxy(function stubbed() {}, {
    get(_, prop) {
      if (Object.hasOwn(fixed, prop)) return fixed[prop];
      if (prop === 'then') return undefined;
      if (prop === Symbol.toPrimitive) return (hint) => (hint === 'number' ? 0 : '');
      if (prop === Symbol.iterator) return function* none() {};
      if (prop === Symbol.asyncIterator) return async function* none() {};
      if (typeof prop === 'symbol') return undefined;
      if (prop === 'name') return path;
      if (prop === 'length') return 0;
      return child(prop);
    },
    has: () => true,
    set: () => true,
    apply: () => child('()'),
    construct: () => child('new'),
  });
}

function hooks() {
  if (globalThis[KEY]) return globalThis[KEY];
  const state = { entries: new Map() };
  globalThis[KEY] = state;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      const entry = state.entries.get(context.parentURL?.split('?')[0]);
      if (entry && !specifier.startsWith('node:'))
        return {
          url: `${SCHEME}${encodeURIComponent(entry.url)}#${encodeURIComponent(specifier)}`,
          shortCircuit: true,
        };
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (!url.startsWith(SCHEME)) return nextLoad(url, context);
      const [entryUrl, spec] = url.slice(SCHEME.length).split('#').map(decodeURIComponent);
      const names = [...(state.entries.get(entryUrl).names.get(spec) ?? [])];
      const lines = [
        `const m = await globalThis[Symbol.for('slicc.stub-import')].module(${JSON.stringify(entryUrl)}, ${JSON.stringify(spec)});`,
        ...names.map((name) =>
          name === 'default'
            ? 'export default m.default;'
            : `export const ${name} = m[${JSON.stringify(name)}];`
        ),
      ];
      return { format: 'module', source: lines.join('\n'), shortCircuit: true };
    },
  });
  state.module = async (entryUrl, spec) => {
    const entry = state.entries.get(entryUrl);
    const given = entry.modules[spec];
    const real = typeof given === 'function' ? await import(new URL(spec, entryUrl).href) : null;
    const chosen = real ? given(real) : (given ?? {});
    return Object.fromEntries(
      [...(entry.names.get(spec) ?? [])].map((name) => [
        name,
        Object.hasOwn(chosen, name) ? chosen[name] : stub(`${spec}:${name}`),
      ])
    );
  };
  return state;
}

export async function stubImport({
  entry,
  load,
  modules = {},
  globals = {},
  browser = BROWSER_GLOBALS,
  until = () => true,
  ms = 10000,
}) {
  const url = new URL(entry).href;
  const state = hooks();
  if (state.entries.has(url)) throw new Error(`stubImport: ${url} was already imported`);
  state.entries.set(url, { url, modules, names: importsOf(readFileSync(new URL(url), 'utf8')) });
  const saved = new Map();
  const define = (name, value) => {
    if (!saved.has(name)) saved.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  };
  const { setTimeout: later, setInterval: every } = globalThis;
  for (const name of browser) define(name, stub(name));
  define('setTimeout', (...args) => later(...args).unref());
  define('setInterval', (...args) => every(...args).unref());
  for (const [name, value] of Object.entries(globals)) define(name, value);
  let restored = false;
  const restore = () => {
    if (restored) return;
    restored = true;
    for (const [name, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globalThis[name];
    }
  };
  let failure = null;
  let done = false;
  const loading = Promise.resolve()
    .then(load)
    .then(
      (namespace) => {
        done = true;
        return namespace;
      },
      (error) => {
        failure = error;
      }
    )
    .finally(restore);
  const deadline = Date.now() + ms;
  try {
    for (;;) {
      if (until()) break;
      if (failure)
        throw new Error(`${url} stopped before the wait was met: ${failure.stack ?? failure}`);
      if (done) throw new Error(`${url} finished without meeting the wait`);
      if (Date.now() > deadline) throw new Error(`${url} didn't meet the wait in ${ms} ms`);
      await new Promise((resolve) => later(resolve, 10));
    }
  } catch (error) {
    restore();
    throw error;
  }
  return { loading, restore, failure: () => failure };
}
