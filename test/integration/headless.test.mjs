import assert from 'node:assert/strict';
import { platform } from 'node:process';
import { test } from 'node:test';
import {
  commandLine,
  headlessByDefault,
  modeFlags,
  SOFTWARE_WEBGL,
} from '../../harness/chrome.mjs';

test('Chrome is headless on a developer machine and headed on CI', () => {
  assert.equal(headlessByDefault({}), true);
  assert.equal(headlessByDefault({ CI: 'true' }), false);
  assert.equal(headlessByDefault({ CI: 'false' }), true);
});

test('SLICC_HEADLESS overrides the default either way', () => {
  assert.equal(headlessByDefault({ CI: 'true', SLICC_HEADLESS: '1' }), true);
  assert.equal(headlessByDefault({ SLICC_HEADLESS: '0' }), false);
});

test('headless adds --headless=new, and realistic is always headed', () => {
  assert.ok(commandLine('/p', [], [], false, false, true).includes('--headless=new'));
  assert.ok(!commandLine('/p', [], [], false, false, false).includes('--headless=new'));
  assert.ok(!commandLine('/p', [], [], true, false, true).includes('--headless=new'));
});

test('a headed Chrome may fall back to SwiftShader, so WebGL works on a display without a GPU', () => {
  assert.ok(
    commandLine('/p', [], [], false, false, false, 'darwin').includes('--enable-unsafe-swiftshader')
  );
  assert.ok(
    commandLine('/p', [], [], true, false, true, 'darwin').includes('--enable-unsafe-swiftshader')
  );
  assert.ok(
    !commandLine('/p', [], [], false, false, true, 'darwin').includes('--enable-unsafe-swiftshader')
  );
});

test('on Linux Chrome runs WebGL on SwiftShader, headed or headless, since from 159 on it no longer falls back to it from a blocklisted llvmpipe', () => {
  for (const [realistic, headless] of [
    [false, false],
    [false, true],
    [true, true],
  ]) {
    const line = commandLine('/p', [], [], realistic, false, headless, 'linux');
    for (const flag of SOFTWARE_WEBGL) assert.ok(line.includes(flag), `${flag} in ${line}`);
  }
  assert.deepEqual(modeFlags(false, 'linux'), SOFTWARE_WEBGL);
  assert.deepEqual(modeFlags(true, 'linux'), ['--headless=new', ...SOFTWARE_WEBGL]);
  assert.deepEqual(modeFlags(false, 'win32'), ['--enable-unsafe-swiftshader']);
  assert.deepEqual(modeFlags(true, 'darwin'), ['--headless=new']);
});

test('Chrome never asks the macOS keychain, so a test run cannot leave a keychain prompt open', () => {
  for (const realistic of [false, true]) {
    const line = commandLine('/p', [], [], realistic, false, true);
    assert.ok(line.includes('--use-mock-keychain'));
    assert.ok(line.includes('--password-store=basic'));
  }
});

test('the harness exports what a repo launching its own Chrome needs to match it', async () => {
  const harness = await import('@ai-ecoverse/slicc-shared-web/harness');
  assert.equal(harness.headlessByDefault({ CI: 'true' }), false);
  assert.equal(harness.headlessByDefault({}), true);
  assert.deepEqual(harness.modeFlags(true), modeFlags(true, platform));
  assert.deepEqual(harness.modeFlags(false), modeFlags(false, platform));
  assert.deepEqual(harness.modeFlags(false, 'linux'), SOFTWARE_WEBGL);
  const screen = await harness.screenFor(false, { CI: 'true' });
  assert.equal(screen.child, null);
  await screen.close();
});
