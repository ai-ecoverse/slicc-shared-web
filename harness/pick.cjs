'use strict';
const { readFileSync } = require('node:fs');
const module_ = require('node:module');
const { join } = require('node:path');
const { pathToFileURL } = require('node:url');

let skip = {};
try {
  skip = JSON.parse(readFileSync(process.env.SLICC_TEST_PICK, 'utf8')).skip ?? {};
} catch {}

if (Object.keys(skip).length > 0 && typeof module_.registerHooks === 'function') {
  const wrapper = pathToFileURL(join(__dirname, 'pick-test.mjs')).href;
  module_.registerHooks({
    resolve(specifier, context, next) {
      if (specifier === 'node:test' && context.parentURL !== wrapper) {
        return { url: wrapper, format: 'module', shortCircuit: true };
      }
      return next(specifier, context);
    },
  });
}
