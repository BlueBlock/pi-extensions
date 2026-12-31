import assert from 'node:assert/strict';
import * as os from 'node:os';
import * as path from 'node:path';
import test from 'node:test';

import modelCompareExtension, { createModelCompareExtension } from './index.js';
import {
  applyPiJsonEvent,
  capText,
  finalizeVariantResult,
  formatCliSummary,
  parseModelList,
} from './lib/compare.js';
import { COMPARE_PANEL_HTML, compactComparePanelData } from './lib/panel-html.js';
import { getModelExtensionArgs, resolvePiSpawnSpec, spawnPiChild } from './lib/spawn.js';

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test('parses comma/newline model list up to 4 models', () => {
  assert.deepEqual(parseModelList('a/1, b/2\nc/3, d/4, e/5'), ['a/1', 'b/2', 'c/3', 'd/4']);
});

test('accumulates JSON delta, usage, TTFT, and error/stopReason events cleanly', () => {
  const state = { id: 'm1', model: 'local/qwen', status: 'working', text: '', error: '', ttftMs: null, totalMs: 2000, inputTokens: 0, outputTokens: 0, totalTokens: 0 };
  applyPiJsonEvent(state, JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'Hel' } }), 120);
  applyPiJsonEvent(state, JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'lo' } }), 200);
  applyPiJsonEvent(state, JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'Hello' }], usage: { input: 10, output: 20, totalTokens: 30 } } }), 500);

  const finalized = finalizeVariantResult({ ...state, status: 'done' });
  assert.equal(finalized.text, 'Hello');
  assert.equal(finalized.ttftMs, 120);
  assert.equal(finalized.outputTokens, 20);
  assert.equal(finalized.tokPerSec, 10);

  const errState = { id: 'm2', model: 'local/qwen', status: 'working', text: '', error: '', ttftMs: null, totalMs: 100, inputTokens: 0, outputTokens: 0, totalTokens: 0 };
  applyPiJsonEvent(errState, JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [], stopReason: 'error' } }), 50);
  assert.match(errState.error, /error/);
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

test('panel HTML includes Stacked toggle, Cancel button, live working stream, and stays well under 256 KB', () => {
  assert.doesNotMatch(COMPARE_PANEL_HTML, /https?:\/\//i);
  assert.match(COMPARE_PANEL_HTML, /Side by side/);
  assert.match(COMPARE_PANEL_HTML, /Stacked/);
  assert.match(COMPARE_PANEL_HTML, /compare-cancel/);
  assert.match(COMPARE_PANEL_HTML, /liveMd\.text = r\.text/);

  const scriptMatch = /<script>([\s\S]*?)<\/script>/.exec(COMPARE_PANEL_HTML);
  assert.ok(scriptMatch && scriptMatch[1]);
  assert.doesNotThrow(() => new Function(scriptMatch[1]));

  const huge = compactComparePanelData({
    prompt: 'p'.repeat(10_000),
    parallel: true,
    running: false,
    results: Array.from({ length: 4 }, (_, i) => ({
      id: `m-${i}`,
      model: `prov/model-${i}`,
      status: 'done',
      text: 'x'.repeat(55_000),
      error: '',
      totalMs: 1000,
      ttftMs: 50,
      outputTokens: 5000,
      tokPerSec: 100,
    })),
  });
  const totalBytes = Buffer.byteLength(COMPARE_PANEL_HTML, 'utf8') + Buffer.byteLength(JSON.stringify(huge), 'utf8');
  assert.ok(totalBytes < 200 * 1024, `expected payload < 200 KB, got ${totalBytes}`);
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

test('throttles progress updates, cancels cleanly via /compare-cancel and session_shutdown, and switches models via pi.setModel', async () => {
  const savedPiChamber = globalThis.pichamber;
  const panels = [];
  const notifications = [];
  const setModelCalls = [];
  const killedChildren = [];
  let setModelReturn = true;

  globalThis.pichamber = {
    apiVersion: 1,
    panel: async (_ctx, panel) => { panels.push(panel); },
    form: async () => ({
      prompt: 'Compare implementations',
      models: 'gpu-a/model-1, gpu-b/model-2',
      parallel: 'false',
    }),
  };

  try {
    const handlers = new Map();
    const commands = new Map();
    const fakePi = {
      on(ev, fn) {
        if (!handlers.has(ev)) handlers.set(ev, []);
        handlers.get(ev).push(fn);
      },
      registerCommand(name, spec) { commands.set(name, spec); },
      setModel: async (m) => {
        setModelCalls.push(m);
        return setModelReturn;
      },
      async emit(ev, payload, ctx) {
        for (const fn of handlers.get(ev) || []) await fn(payload, ctx);
      },
    };

    const run1 = createDeferred();
    let activeSignal = null;
    let modelCalls = 0;

    const ext = createModelCompareExtension({
      panelThrottleMs: 50,
      killChild: async (ch) => { killedChildren.push(ch); },
      runModel: async ({ model, signal, onProgress, onChild }) => {
        modelCalls += 1;
        activeSignal = signal;
        const fakeChild = { pid: 1000 + modelCalls, exitCode: null };
        onChild(fakeChild);

        // Emit 8 rapid progress chunks; throttling should collapse them instead of flooding panel calls.
        for (let i = 1; i <= 8; i += 1) {
          onProgress({ text: `chunk-${i}`, outputTokens: i, totalMs: i * 5 });
        }

        if (signal) {
          signal.addEventListener('abort', () => {
            onChild(null);
            run1.resolve(finalizeVariantResult({ id: 'aborted', model, status: 'failed', text: '', error: 'Cancelled', totalMs: 20 }));
          }, { once: true });
        }
        return run1.promise;
      },
    });

    ext(fakePi);
    const modelA = { provider: 'gpu-a', id: 'model-1' };
    const modelB = { provider: 'gpu-b', id: 'model-2' };
    const ctx = {
      cwd: process.cwd(),
      model: modelA,
      modelRegistry: {
        getAvailable: () => [modelA],
        getAll: () => [modelA, modelB],
      },
      ui: { notify: (msg, type) => notifications.push({ msg, type }) },
    };

    await fakePi.emit('session_start', {}, ctx);
    const panelsBeforeCompare = panels.length;

    // Launch compare in background and verify throttled progress + /compare-cancel cleanup.
    const comparePromise = commands.get('compare').handler('', ctx);
    await new Promise((r) => setTimeout(r, 15));

    // Only initial + model-1 working panels should have fired before the 50ms throttle window elapsed (not 8+ unthrottled spam calls).
    assert.ok(panels.length - panelsBeforeCompare <= 3, `expected throttled panel count <= 3, got ${panels.length - panelsBeforeCompare}`);

    await commands.get('compare-cancel').handler('', ctx);
    await comparePromise;

    assert.equal(activeSignal.aborted, true);
    assert.equal(killedChildren.length, 1);
    // Second model in sequential mode must NOT have spawned after cancel!
    assert.equal(modelCalls, 1);

    // Also verify session_shutdown aborts and kills an in-flight run cleanly.
    const run2 = createDeferred();
    let shutdownSignal = null;
    const ext2 = createModelCompareExtension({
      panelThrottleMs: 50,
      killChild: async (ch) => { killedChildren.push(ch); },
      runModel: async ({ model, signal, onChild }) => {
        shutdownSignal = signal;
        onChild({ pid: 2222, exitCode: null });
        signal.addEventListener('abort', () => {
          onChild(null);
          run2.resolve(finalizeVariantResult({ id: 'sd', model, status: 'failed', text: '', error: 'Session shutting down', totalMs: 10 }));
        }, { once: true });
        return run2.promise;
      },
    });
    const handlers2 = new Map();
    const commands2 = new Map();
    const fakePi2 = {
      on(ev, fn) {
        if (!handlers2.has(ev)) handlers2.set(ev, []);
        handlers2.get(ev).push(fn);
      },
      registerCommand(name, spec) { commands2.set(name, spec); },
    };
    ext2(fakePi2);
    for (const fn of handlers2.get('session_start') || []) await fn({}, ctx);
    const runPromise2 = commands2.get('compare').handler('', ctx);
    await new Promise((r) => setTimeout(r, 10));
    for (const fn of handlers2.get('session_shutdown') || []) await fn({}, ctx);
    await runPromise2;
    assert.equal(shutdownSignal.aborted, true);
    assert.equal(killedChildren.length, 2);

    // compare-use-model switches via pi.setModel directly when model exists in registry.
    await commands.get('compare-use-model').handler('gpu-b/model-2', ctx);
    assert.equal(setModelCalls.length, 1);
    assert.equal(setModelCalls[0], modelB);
    assert.match(notifications[notifications.length - 1].msg, /Switched active session model to gpu-b\/model-2/);

    // Missing auth (`setModel` returns false) surfaces clear warning.
    setModelReturn = false;
    await commands.get('compare-use-model').handler('gpu-a/model-1', ctx);
    assert.equal(notifications[notifications.length - 1].type, 'warning');
    assert.match(notifications[notifications.length - 1].msg, /missing provider auth/i);

    // Unknown model falls back cleanly to manual /model hint.
    await commands.get('compare-use-model').handler('other/unknown-model', ctx);
    assert.match(notifications[notifications.length - 1].msg, /Run \/model other\/unknown-model/);
  } finally {
    globalThis.pichamber = savedPiChamber;
  }
});

test('resolvePiSpawnSpec reuses Electron executable, enables builtin:llama.cpp, and spawnPiChild sets PI_EXTENSION_CHILD=1', async () => {
  assert.deepEqual(getModelExtensionArgs('llama.cpp/qwen3-coder'), ['-e', 'builtin:llama.cpp']);
  assert.deepEqual(getModelExtensionArgs('LLAMA.CPP/model-x'), ['-e', 'builtin:llama.cpp']);
  assert.deepEqual(getModelExtensionArgs('ollama/qwen3'), []);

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
    args: ['-e', 'process.stdout.write(JSON.stringify({e:process.env.ELECTRON_RUN_AS_NODE,c:process.env.PI_EXTENSION_CHILD}))'],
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
  assert.deepEqual(JSON.parse(out), { e: '1', c: '1' });
});
