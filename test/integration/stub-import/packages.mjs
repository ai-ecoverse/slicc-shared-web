import { parse, version } from 'acorn';
import { 'kebab-name' as kebab, start } from 'no-such-package';

start();
globalThis.stubImportPackages = {
  parsed: parse('1', { ecmaVersion: 'latest' }),
  version: typeof version,
  kebab: typeof kebab,
};
