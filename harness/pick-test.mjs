import { readFileSync } from 'node:fs';
import { isAbsolute, normalize, relative } from 'node:path';
import real from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInThisContext } from 'node:vm';

export * from 'node:test';

const self = fileURLToPath(import.meta.url);
const pick = (() => {
  try {
    return JSON.parse(readFileSync(process.env.SLICC_TEST_PICK, 'utf8'));
  } catch {
    return {};
  }
})();
const skip = new Map(
  Object.entries(pick.skip ?? {}).map(([file, names]) => [file, new Set(names)])
);
const reason = `slicc-model: no real failure in ${pick.window ?? 30} days and not sampled for ${String(pick.sha ?? '').slice(0, 12)}`;
const vias = new Map();
let patched = false;

const pathOf = (name) => (name.startsWith('file:') ? fileURLToPath(name) : name);
const outside = (name) =>
  Boolean(name) && !name.startsWith('node:') && pathOf(name) !== self && isAbsolute(pathOf(name));

function caller() {
  const prepare = Error.prepareStackTrace;
  Error.prepareStackTrace = (_, frames) => frames;
  const frames = new Error().stack;
  Error.prepareStackTrace = prepare;
  const frame = frames.find((candidate) => outside(candidate.getFileName()));
  return (
    frame && {
      name: frame.getFileName(),
      path: pathOf(frame.getFileName()),
      line: frame.getLineNumber(),
      column: frame.getColumnNumber(),
    }
  );
}

const plain = (fn, that, args) => fn.apply(that, args);

function via(frame) {
  if (!frame) return plain;
  const key = `${frame.name}:${frame.line}:${frame.column}`;
  if (!vias.has(key)) {
    const code = `(function (f, t, a) { return f.\n${' '.repeat(frame.column - 1)}apply(t, a); })`;
    vias.set(key, runInThisContext(code, { filename: frame.name, lineOffset: frame.line - 2 }));
  }
  return vias.get(key);
}

function patch(fn) {
  if (typeof fn !== 'function' || patched) return fn;
  const hooked = function (context, ...rest) {
    if (!patched && typeof context?.test === 'function') {
      patched = true;
      const prototype = Object.getPrototypeOf(context);
      const original = prototype.test;
      prototype.test = function (...args) {
        return call(original, this, args);
      };
    }
    return fn.call(this, context, ...rest);
  };
  Object.defineProperty(hooked, 'length', { value: fn.length });
  Object.defineProperty(hooked, 'name', { value: fn.name });
  return hooked;
}

const IDENT = /^\s*(?:async\s+)?(?:function\b[^(]*)?\(?\s*([A-Za-z_$][\w$]*)\s*[,)=]/;

const REGISTERS = /\barguments\b|(?<![\w$.])(?:test|it|describe|suite)\s*(?:\.\s*\w+\s*)?\(/;

export function parents(fn) {
  if (typeof fn !== 'function') return false;
  const source = Function.prototype.toString.call(fn);
  const open = source.search(/=>|\{/);
  if (REGISTERS.test(source.slice(Math.max(open, 0)))) return true;
  if (fn.length === 0) return false;
  const param = IDENT.exec(source)?.[1];
  if (!param) return true;
  const body = source.slice(source.indexOf(param) + param.length);
  const name = param.replace(/\$/g, '\\$');
  return new RegExp(
    `\\b${name}\\s*(?:\\.\\s*(?:test|it)\\b|\\[|[,)\\]}])|[(,\\[{]\\s*${name}\\s*[,)\\]}]|\\.\\.\\.\\s*${name}\\b|=\\s*${name}\\b`
  ).test(body);
}

function adjust(args, frame) {
  const at = args.findIndex((arg) => typeof arg === 'function');
  const fn = at >= 0 ? args[at] : undefined;
  const name = typeof args[0] === 'string' ? args[0] : (fn?.name ?? '');
  const file = frame && normalize(relative(process.cwd(), frame.path));
  if (!skip.get(file)?.has(name) || parents(fn)) return at >= 0 ? args.with(at, patch(fn)) : args;
  const options = args.find((arg) => arg && typeof arg === 'object');
  return [name, { ...options, skip: reason }, fn];
}

function call(original, that, args) {
  const frame = caller();
  return via(frame)(original, that, adjust(args, frame));
}

function wrap(original) {
  const wrapped = function (...args) {
    return call(original, this, args);
  };
  return Object.assign(wrapped, original);
}

const test = wrap(real);
const it = wrap(real.it);
test.test = test;
test.it = it;

export { it, test, test as 'module.exports' };
export default test;
