import assert from 'node:assert/strict';
import * as os from 'node:os';
import * as path from 'node:path';
import test from 'node:test';

import modelCompareExtension from './index.js';
import {
  applyPiJsonEvent,
  capText,
  finalizeVariantResult,
  formatCliSummary,
  parseModelList,
} from './lib/compare.js';
import { resolvePiSpawnSpec, spawnPiChild } from './lib/spawn.js';

test('parses comma/newline model list up to 4 models', () => {
  assert.deepEqual(parseModelList('a/1, b/2\nc/3, d/4, e/5'), ['a/1', 'b/2', 'c/3', 'd/4']);
});

test('accumulates JSON delta, usage, TTFT, and error events cleanly', () => {
  const state = { id: 'm1', model: 'local/qwen', status: 'working', text: '', error: '', ttftMs: null, totalMs: 2000, inputTokens: 0, outputTokens: 0, totalTokens: 0 };
  applyPiJsonEvent(state, JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'Hel' } }), 120);
  applyPiJsonEvent(state, JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'lo' } }), 200);
  applyPiJsonEvent(state, JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'Hello' }], usage: { input: 10, output: 20, totalTokens: 30 } } }), 500);

  const finalized = finalizeVariantResult({ ...state, status: 'done' });
  assert.equal(finalized.text, 'Hello');
  assert.equal(finalized.ttftMs, 120);
  assert.equal(finalized.outputTokens, 20);
  assert.equal(finalized.tokPerSec, 10);
});

test('caps oversized output and keeps partial failures readable', () => {
  const capped = capText('x'.repeat(100), 20);
  assert.equal(capped.truncated, true);
  assert.match(capped.text, /truncated/);

  const summary = formatCliSummary({
    prompt: 'Explain X',
    parallel: false,
    results: [
      { model: 'm1', status: 'done', text: 'Good answer', error: '', totalMs: 500, ttftMs: 100, outputTokens: 10, tokPerSec: 20 },
      { model: 'm2', status: 'failed', text: '', error: 'Timeout', totalMs: 1000, ttftMs: null, outputTokens: 0, tokPerSec: null },
    ],
  });
  assert.match(summary, /Good answer/);
  assert.match(summary, /Error: Timeout/);
});

test('pichamber.form uses initial (never defaultValue) on /compare', async () => {
  const savedPiChamber = globalThis.pichamber;
  let formFieldsSeen = null;

  globalThis.pichamber = {
    apiVersion: 1,
    panel: async () => {},
    form: async (_ctx, _title, fields) => {
      formFieldsSeen = fields;
      return undefined; // cancel before spawning child pi
    },
  };

  try {
    const commands = new Map();
    modelCompareExtension({
      on: () => {},
      registerCommand: (name, spec) => commands.set(name, spec),
    });

    const ctx = {
      cwd: process.cwd(),
      model: { provider: 'gpu-a', id: 'coder-1' },
      ui: { notify: () => {} },
    };

    await commands.get('compare').handler('Compare these answers', ctx);
    assert.ok(Array.isArray(formFieldsSeen) && formFieldsSeen.length === 3);
    for (const field of formFieldsSeen) {
      assert.equal('defaultValue' in field, false, `field ${field.id} must not use defaultValue`);
      assert.equal(typeof field.initial, 'string', `field ${field.id} must set string initial`);
    }
    assert.equal(formFieldsSeen.find((f) => f.id === 'prompt').initial, 'Compare these answers');
    assert.equal(formFieldsSeen.find((f) => f.id === 'models').initial, 'gpu-a/coder-1');
    assert.equal(formFieldsSeen.find((f) => f.id === 'parallel').initial, 'false');
  } finally {
    globalThis.pichamber = savedPiChamber;
  }
});

test('resolvePiSpawnSpec reuses Electron executable with ELECTRON_RUN_AS_NODE=1 and spawnPiChild propagates envOverrides', async () => {
  const winAgent = 'C:\\Users\\tester\\.pi\\agent';
  const launcherJs = path.join(winAgent, 'bin', 'pi-launcher.js');
  const electronExe = 'C:\\Program Files\\PiChamber\\PiChamber.exe';

  const electronSpec = resolvePiSpawnSpec({
    platform: 'win32',
    env: { PI_CODING_AGENT_DIR: winAgent },
    execPath: electronExe,
    versions: { node: '22.14.0', electron: '35.0.0' },
    existsSync: (p) => p === launcherJs,
    readFileSync: () => '',
  });
  assert.equal(electronSpec.usesCmd, false);
  assert.equal(electronSpec.command, electronExe);
  assert.deepEqual(electronSpec.argsPrefix, [launcherJs]);
  assert.deepEqual(electronSpec.envOverrides, { ELECTRON_RUN_AS_NODE: '1' });

  const posix = resolvePiSpawnSpec({ platform: 'linux', env: {}, existsSync: () => false });
  assert.equal(posix.command, 'pi');
  assert.deepEqual(posix.envOverrides, {});

  const { child } = spawnPiChild({
    args: ['-e', 'process.stdout.write(String(process.env.ELECTRON_RUN_AS_NODE || ""))'],
    cwd: os.tmpdir(),
    env: { ...process.env, electron_run_as_node: '0' },
    spec: {
      command: process.execPath,
      argsPrefix: [],
      envOverrides: { ELECTRON_RUN_AS_NODE: '1' },
      usesCmd: false,
    },
  });
  const out = await new Promise((resolve, reject) => {
    let stdout = '';
    child.stdout.on('data', (c) => { stdout += c.toString('utf8'); });
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve(stdout) : reject(new Error(`exit ${code}`))));
  });
  assert.equal(out, '1');
});
