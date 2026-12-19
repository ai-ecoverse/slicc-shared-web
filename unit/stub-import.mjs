import { readFileSync, realpathSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parse } from 'acorn';
import { compile, typed } from './typescript.mjs';

const SCHEME = 'slicc-stub-import:';
const REAL = 'slicc-stub-import-real:';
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

const named = (node) => (node.type === 'Literal' ? String(node.value) : node.name);

function walk(node, visit) {
  if (!node || typeof node.type !== 'string') return;
  visit(node);
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) for (const item of value) walk(item, visit);
    else if (value && typeof value === 'object') walk(value, visit);
  }
}

export function importsOf(source, filename = 'entry.mjs') {
  const code = typed.test(filename) ? compile(source, filename).code : source;
  const tree = parse(code, { ecmaVersion: 'latest', sourceType: 'module' });
  const found = new Map();
  const namespaces = new Map();
  const add = (spec, name) => {
    if (!found.has(spec)) found.set(spec, new Set());
    if (name !== undefined) found.get(spec).add(name);
  };
  for (const node of tree.body) {
    if (node.type !== 'ImportDeclaration') continue;
    add(node.source.value);
    for (const specifier of node.specifiers) {
      if (specifier.type === 'ImportDefaultSpecifier') add(node.source.value, 'default');
      else if (specifier.type === 'ImportSpecifier')
        add(node.source.value, named(specifier.imported));
      else namespaces.set(specifier.local.name, node.source.value);
    }
  }
  walk(tree, (node) => {
    if (
      node.type === 'MemberExpression' &&
      node.object.type === 'Identifier' &&
      namespaces.has(node.object.name) &&
      (!node.computed || node.property.type === 'Literal')
    )
      add(namespaces.get(node.object.name), named(node.property));
    if (
      node.type === 'VariableDeclarator' &&
      node.id.type === 'ObjectPattern' &&
      node.init?.type === 'Identifier' &&
      namespaces.has(node.init.name)
    )
      for (const property of node.id.properties)
        if (property.type === 'Property' && (!property.computed || property.key.type === 'Literal'))
          add(namespaces.get(node.init.name), named(property.key));
  });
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
      if (specifier.startsWith(REAL)) {
        const [entryUrl, spec] = specifier.slice(REAL.length).split('#').map(decodeURIComponent);
        return nextResolve(spec, { ...context, parentURL: entryUrl });
      }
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
        ...names.map((name, i) => `const v${i} = m[${JSON.stringify(name)}];`),
        `export { ${names.map((name, i) => `v${i} as ${JSON.stringify(name)}`).join(', ')} };`,
      ];
      return { format: 'module', source: lines.join('\n'), shortCircuit: true };
    },
  });
  state.module = async (entryUrl, spec) => {
    const entry = state.entries.get(entryUrl);
    const given = entry.modules[spec];
    const real =
      typeof given === 'function'
        ? await import(`${REAL}${encodeURIComponent(entryUrl)}#${encodeURIComponent(spec)}`)
        : null;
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
  const url = pathToFileURL(realpathSync(fileURLToPath(new URL(entry)))).href;
  const state = hooks();
  if (state.entries.has(url)) throw new Error(`stubImport: ${url} was already imported`);
  state.entries.set(url, {
    url,
    modules,
    names: importsOf(readFileSync(new URL(url), 'utf8'), new URL(url).pathname),
  });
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
