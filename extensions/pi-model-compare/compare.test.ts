import assert from 'node:assert/strict';
import * as os from 'node:os';
import * as path from 'node:path';
import test from 'node:test';

import modelCompareExtension, { createModelCompareExtension } from './index.ts';
import {
  applyPiJsonEvent,
  capText,
  finalizeVariantResult,
  formatCliSummary,
  parseModelList,
} from './lib/compare.ts';
import type { CompareVariantResult, CompareVariantState } from './lib/compare.ts';
import { COMPARE_PANEL_HTML, compactComparePanelData } from './lib/panel-html.ts';
import type { ComparePanelData } from './lib/panel-html.ts';
import { getModelExtensionArgs, resolvePiSpawnSpec, spawnPiChild } from './lib/spawn.ts';

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
}

interface FakeChild {
  pid: number;
  exitCode: number | null;
}

type FakeEventHandler = (event: unknown, ctx: PiContext) => unknown;

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test('parses comma/newline model list up to 4 models', () => {
  assert.deepEqual(parseModelList('a/1, b/2\nc/3, d/4, e/5'), ['a/1', 'b/2', 'c/3', 'd/4']);
});

test('accumulates JSON delta, usage, TTFT, and error/stopReason events cleanly', () => {
  const state: CompareVariantState = { id: 'm1', model: 'local/qwen', status: 'working', text: '', error: '', ttftMs: null, totalMs: 2000, inputTokens: 0, outputTokens: 0, totalTokens: 0 };
  applyPiJsonEvent(state, JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'Hel' } }), 120);
  applyPiJsonEvent(state, JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'lo' } }), 200);
  applyPiJsonEvent(state, JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'Hello' }], usage: { input: 10, output: 20, totalTokens: 30 } } }), 500);

  const finalized = finalizeVariantResult({ ...state, status: 'done' });
  assert.equal(finalized.text, 'Hello');
  assert.equal(finalized.ttftMs, 120);
  assert.equal(finalized.outputTokens, 20);
  assert.equal(finalized.tokPerSec, 10);

  const errState: CompareVariantState = { id: 'm2', model: 'local/qwen', status: 'working', text: '', error: '', ttftMs: null, totalMs: 100, inputTokens: 0, outputTokens: 0, totalTokens: 0 };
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

test('pichamber.form uses initial (never defaultValue) on /compare in both fallback and model-dropdown modes', async () => {
  const savedPiChamber = globalThis.pichamber;
  const formsSeen: PiChamberFormField[][] = [];

  globalThis.pichamber = {
    apiVersion: 1,
    panel: async () => {},
    form: async (_ctx, _title, fields) => {
      formsSeen.push(fields);
      return undefined; // cancel before spawning child pi
    },
  };

  try {
    const commands = new Map<string, PiCommandDefinition>();
    modelCompareExtension({
      on: () => {},
      registerCommand: (name, spec) => commands.set(name, spec),
    });

    const compareCmd = commands.get('compare');
    assert.ok(compareCmd);

    // Fallback (empty modelRegistry) -> 5 fields.
    const ctxNoReg: PiContext = {
      cwd: process.cwd(),
      model: { provider: 'gpu-a', id: 'coder-1' },
      ui: { notify: () => {} },
    };
    await compareCmd.handler('Compare these answers', ctxNoReg);
    assert.equal(formsSeen[0].length, 5);
    for (const field of formsSeen[0]) {
      assert.equal('defaultValue' in field, false, `field ${field.id} must not use defaultValue`);
      assert.equal(typeof field.initial, 'string', `field ${field.id} must set string initial`);
    }
    assert.equal(formsSeen[0].find((f) => f.id === 'prompt')?.initial, 'Compare these answers');
    assert.equal(formsSeen[0].find((f) => f.id === 'models')?.initial, 'gpu-a/coder-1');
    assert.equal(formsSeen[0].find((f) => f.id === 'blind')?.initial, 'false');

    // Populated modelRegistry -> 10 dropdown fields (<= 12 limit).
    const ctxWithReg: PiContext = {
      cwd: process.cwd(),
      model: { provider: 'gpu-a', id: 'coder-1' },
      modelRegistry: {
        getAvailable: () => [
          { provider: 'gpu-a', id: 'coder-1' },
          { provider: 'gpu-b', id: 'coder-2' },
        ],
      },
      ui: { notify: () => {} },
    };
    await compareCmd.handler('Compare with dropdowns', ctxWithReg);
    assert.equal(formsSeen[1].length, 10);
    assert.equal(formsSeen[1].find((f) => f.id === 'model1')?.type, 'select');
    assert.equal(formsSeen[1].find((f) => f.id === 'model2')?.type, 'select');
    for (const field of formsSeen[1]) {
      assert.equal('defaultValue' in field, false);
      assert.equal(typeof field.initial, 'string');
    }
  } finally {
    globalThis.pichamber = savedPiChamber;
  }
});

test('supports Blind A/B masking + reveal/pick winner, load into composer, judge summary, and usage reporting', async () => {
  const savedPiChamber = globalThis.pichamber;
  const panels: PiChamberPanelPatch[] = [];
  const usages: Array<{ kind: string; provider: string; model: string; usage: PiUsage; note?: string }> = [];
  let editorText = '';

  globalThis.pichamber = {
    apiVersion: 1,
    panel: async (_ctx, p) => { panels.push(p); },
    form: async () => ({
      prompt: 'Explain lock-free queues',
      model1: 'gpu-a/alpha',
      thinking1: 'low',
      model2: 'gpu-b/beta',
      thinking2: 'high',
      model3: '(none)',
      model4: '(none)',
      models: '',
      parallel: 'false',
      blind: 'true',
    }),
  };

  try {
    const handlers = new Map<string, FakeEventHandler[]>();
    const commands = new Map<string, PiCommandDefinition>();
    const fakePi: PiExtensionAPI = {
      on(ev, fn) {
        let list = handlers.get(ev);
        if (!list) {
          list = [];
          handlers.set(ev, list);
        }
        list.push(fn);
      },
      registerCommand(name, spec) { commands.set(name, spec); },
      appendUsage: (u) => usages.push(u),
    };

    const runSpecs: Array<{ model: string; thinking: string | undefined; isJudge: boolean }> = [];
    const ext = createModelCompareExtension({
      runModel: async ({ model, thinking, prompt }) => {
        runSpecs.push({ model, thinking, isJudge: prompt.includes('Compare the model responses') });
        return finalizeVariantResult({
          id: model.replace('/', '-'),
          model,
          thinking,
          status: 'done',
          text: prompt.includes('Compare the model responses') ? 'Candidate 2 is clearer.' : `Answer from ${model}`,
          error: '',
          totalMs: 250,
          ttftMs: 40,
          inputTokens: 50,
          outputTokens: 40,
          totalTokens: 90,
        });
      },
    });

    ext(fakePi);
    const ctx: PiContext = {
      cwd: process.cwd(),
      model: { provider: 'gpu-a', id: 'alpha' },
      modelRegistry: {
        getAvailable: () => [
          { provider: 'gpu-a', id: 'alpha' },
          { provider: 'gpu-b', id: 'beta' },
        ],
      },
      ui: {
        notify: () => {},
        setEditorText: (t) => { editorText = t; },
      },
    };

    for (const fn of handlers.get('session_start') || []) await fn({}, ctx);
    assert.equal(panels[0].icon, 'layout-column');

    const compareCmd = commands.get('compare');
    const judgeCmd = commands.get('compare-judge');
    const loadCmd = commands.get('compare-load-composer');
    const revealCmd = commands.get('compare-reveal');
    assert.ok(compareCmd && judgeCmd && loadCmd && revealCmd);

    await compareCmd.handler('', ctx);

    // Real model names MUST be masked while Blind A/B is unrevealed!
    const blindData = panels[panels.length - 1].body?.data as ComparePanelData;
    assert.equal(blindData.blind, true);
    assert.equal(blindData.revealed, false);
    assert.deepEqual(blindData.results.map((r) => r.model), ['Candidate 1', 'Candidate 2']);
    assert.equal(runSpecs[0].thinking, 'low');
    assert.equal(runSpecs[1].thinking, 'high');
    assert.equal(usages.length, 2);

    // Judge summary evaluates both responses and reports usage.
    await judgeCmd.handler('', ctx);
    const judgeData = panels[panels.length - 1].body?.data as ComparePanelData;
    assert.equal(judgeData.judge?.status, 'done');
    assert.match(judgeData.judge?.text ?? '', /Candidate 2 is clearer/);
    assert.equal(usages.length, 3);

    // Load response 1 into composer.
    await loadCmd.handler('1', ctx);
    assert.equal(editorText, 'Answer from gpu-b/beta');

    // Reveal & pick winner index 1 -> unmasks real model names and sets winnerIndex!
    await revealCmd.handler('1', ctx);
    const revealedData = panels[panels.length - 1].body?.data as ComparePanelData;
    assert.equal(revealedData.revealed, true);
    assert.equal(revealedData.winnerIndex, 1);
    assert.deepEqual(revealedData.results.map((r) => r.model), ['gpu-a/alpha', 'gpu-b/beta']);
  } finally {
    globalThis.pichamber = savedPiChamber;
  }
});

test('throttles progress updates, cancels cleanly via /compare-cancel and session_shutdown, and switches models via pi.setModel', async () => {
  const savedPiChamber = globalThis.pichamber;
  const panels: PiChamberPanelPatch[] = [];
  const notifications: Array<{ msg: string; type: string | undefined }> = [];
  const setModelCalls: PiModel[] = [];
  const killedChildren: Array<FakeChild | null | undefined> = [];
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
    const handlers = new Map<string, FakeEventHandler[]>();
    const commands = new Map<string, PiCommandDefinition>();
    const fakePi: PiExtensionAPI & {
      emit: (ev: string, payload: unknown, ctx: PiContext) => Promise<void>;
    } = {
      on(ev, fn) {
        let list = handlers.get(ev);
        if (!list) {
          list = [];
          handlers.set(ev, list);
        }
        list.push(fn);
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

    const run1 = createDeferred<CompareVariantResult>();
    let activeSignal: AbortSignal | undefined;
    let modelCalls = 0;

    const ext = createModelCompareExtension<FakeChild>({
      panelThrottleMs: 50,
      killChild: async (ch) => { killedChildren.push(ch); },
      runModel: async ({ model, signal, onProgress, onChild }) => {
        modelCalls += 1;
        activeSignal = signal;
        const fakeChild: FakeChild = { pid: 1000 + modelCalls, exitCode: null };
        onChild?.(fakeChild);

        // Emit 8 rapid progress chunks; throttling should collapse them instead of flooding panel calls.
        for (let i = 1; i <= 8; i += 1) {
          onProgress?.({ text: `chunk-${i}`, outputTokens: i, totalMs: i * 5 });
        }

        if (signal) {
          signal.addEventListener('abort', () => {
            onChild?.(null);
            run1.resolve(finalizeVariantResult({ id: 'aborted', model, status: 'failed', text: '', error: 'Cancelled', totalMs: 20 }));
          }, { once: true });
        }
        return run1.promise;
      },
    });

    ext(fakePi);
    const modelA: PiModel = { provider: 'gpu-a', id: 'model-1' };
    const modelB: PiModel = { provider: 'gpu-b', id: 'model-2' };
    const ctx: PiContext = {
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

    const compareCmd = commands.get('compare');
    const cancelCmd = commands.get('compare-cancel');
    const useModelCmd = commands.get('compare-use-model');
    assert.ok(compareCmd && cancelCmd && useModelCmd);

    // Launch compare in background and verify throttled progress + /compare-cancel cleanup.
    const comparePromise = compareCmd.handler('', ctx);
    await new Promise((r) => setTimeout(r, 15));

    // Only initial + model-1 working panels should have fired before the 50ms throttle window elapsed (not 8+ unthrottled spam calls).
    assert.ok(panels.length - panelsBeforeCompare <= 3, `expected throttled panel count <= 3, got ${panels.length - panelsBeforeCompare}`);

    await cancelCmd.handler('', ctx);
    await comparePromise;

    assert.equal(activeSignal?.aborted, true);
    assert.equal(killedChildren.length, 1);
    // Second model in sequential mode must NOT have spawned after cancel!
    assert.equal(modelCalls, 1);

    // Also verify session_shutdown aborts and kills an in-flight run cleanly.
    const run2 = createDeferred<CompareVariantResult>();
    let shutdownSignal: AbortSignal | undefined;
    const ext2 = createModelCompareExtension<FakeChild>({
      panelThrottleMs: 50,
      killChild: async (ch) => { killedChildren.push(ch); },
      runModel: async ({ model, signal, onChild }) => {
        shutdownSignal = signal;
        onChild?.({ pid: 2222, exitCode: null });
        signal?.addEventListener('abort', () => {
          onChild?.(null);
          run2.resolve(finalizeVariantResult({ id: 'sd', model, status: 'failed', text: '', error: 'Session shutting down', totalMs: 10 }));
        }, { once: true });
        return run2.promise;
      },
    });
    const handlers2 = new Map<string, FakeEventHandler[]>();
    const commands2 = new Map<string, PiCommandDefinition>();
    const fakePi2: PiExtensionAPI = {
      on(ev, fn) {
        let list = handlers2.get(ev);
        if (!list) {
          list = [];
          handlers2.set(ev, list);
        }
        list.push(fn);
      },
      registerCommand(name, spec) { commands2.set(name, spec); },
    };
    ext2(fakePi2);
    for (const fn of handlers2.get('session_start') || []) await fn({}, ctx);
    const compareCmd2 = commands2.get('compare');
    assert.ok(compareCmd2);
    const runPromise2 = compareCmd2.handler('', ctx);
    await new Promise((r) => setTimeout(r, 10));
    for (const fn of handlers2.get('session_shutdown') || []) await fn({}, ctx);
    await runPromise2;
    assert.equal(shutdownSignal?.aborted, true);
    assert.equal(killedChildren.length, 2);

    // compare-use-model switches via pi.setModel directly when model exists in registry.
    await useModelCmd.handler('gpu-b/model-2', ctx);
    assert.equal(setModelCalls.length, 1);
    assert.equal(setModelCalls[0], modelB);
    assert.match(notifications[notifications.length - 1].msg, /Switched active session model to gpu-b\/model-2/);

    // Missing auth (`setModel` returns false) surfaces clear warning.
    setModelReturn = false;
    await useModelCmd.handler('gpu-a/model-1', ctx);
    assert.equal(notifications[notifications.length - 1].type, 'warning');
    assert.match(notifications[notifications.length - 1].msg, /missing provider auth/i);

    // Unknown model falls back cleanly to manual /model hint.
    await useModelCmd.handler('other/unknown-model', ctx);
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
  const out = await new Promise<string>((resolve, reject) => {
    let stdout = '';
    child.stdout?.on('data', (c: Buffer) => { stdout += c.toString('utf8'); });
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve(stdout) : reject(new Error(`exit ${code}`))));
  });
  assert.deepEqual(JSON.parse(out), { e: '1', c: '1' });
});
