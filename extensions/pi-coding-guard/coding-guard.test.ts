import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import test from 'node:test';

import { createCodingGuardExtension } from './index.ts';
import {
  DEFAULT_SHELL_TIMEOUT_SEC,
  DEFAULT_SLOW_SHELL_TIMEOUT_SEC,
  buildEditRescueNote,
  buildShellTimeoutRescueNote,
  compactShellOutput,
  findBestMatchingWindow,
  isShellTimeoutError,
  isSlowShellCommand,
  parseShellTimeoutSetting,
  resolveShellCommandTimeoutSec,
  resolveVerifyConfig,
  runVerifyShellCommand,
} from './lib/guard.ts';

type PiEventHandler = Parameters<PiExtensionAPI['on']>[1];

interface FakePi extends PiExtensionAPI {
  handlers: Map<string, PiEventHandler[]>;
  commands: Map<string, PiCommandDefinition>;
  readonly registeredTools: number;
  emit: (event: string, payload: unknown, ctx: PiContext) => Promise<unknown>;
}

interface ToolResultPatch {
  content?: PiContentBlock[];
}

interface SettlePatch {
  continue?: boolean;
  entries?: Array<{ content: string }>;
}

function createFakePi(): FakePi {
  const handlers = new Map<string, PiEventHandler[]>();
  const commands = new Map<string, PiCommandDefinition>();
  let registeredTools = 0;
  return {
    handlers,
    commands,
    get registeredTools(): number { return registeredTools; },
    registerTool(): void { registeredTools += 1; },
    on(event: string, fn: PiEventHandler): void {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
    },
    registerCommand(name: string, def: PiCommandDefinition): void { commands.set(name, def); },
    async emit(event: string, payload: unknown, ctx: PiContext): Promise<unknown> {
      let result: unknown;
      for (const fn of handlers.get(event) ?? []) {
        const r = await fn(payload, ctx);
        if (r !== undefined) result = r;
      }
      return result;
    },
  };
}

test('findBestMatchingWindow locates drifted oldText with accurate 1-indexed line numbers', () => {
  const src = [
    'export function alpha() {',
    '  return 1;',
    '}',
    '',
    'export function parseRetryHeader(raw) {',
    '\tif (typeof raw !== "string") {',
    '\t\treturn { ok: false, seconds: null };',
    '\t}',
    '\treturn { ok: true, seconds: Number(raw) };',
    '}',
  ].join('\n');

  const drifted = 'export function parseRetryHeader(raw) {\n  if (typeof raw !== "string") {\n    return { ok: false };';
  const match = findBestMatchingWindow(src, drifted);
  assert.ok(match);
  assert.ok(match.startLine <= 5 && match.endLine >= 9);
  assert.match(match.snippet, /5 \| export function parseRetryHeader/);

  // Short 1-line expression drift (trailing semicolon + 1-char vars) still rescues cleanly,
  // while bare single-keyword lines like `return;` / `continue;` do not false-match unrelated needles.
  const shortSrc = 'export function add(a, b) {\n  return a + b;\n}\n';
  const shortMatch = findBestMatchingWindow(shortSrc, 'return a + b + 999;');
  assert.ok(shortMatch);
  assert.match(shortMatch.snippet, /2 \|   return a \+ b;/);

  const keywordOnlySrc = 'function noop() {\n  return;\n}\n';
  assert.equal(findBestMatchingWindow(keywordOnlySrc, 'return completelyDifferentCall(xyz);'), null);
});

test('compactShellOutput collapses noisy middle lines while keeping head, error lines, and tail', () => {
  const lines = [
    ...Array.from({ length: 25 }, (_, i) => `setup line ${i + 1}`),
    ...Array.from({ length: 200 }, (_, i) => (i === 100 ? 'TypeError: cannot read property foo of undefined' : `verbose build log line ${i} ${'x'.repeat(60)}`)),
    ...Array.from({ length: 40 }, (_, i) => `summary tail ${i + 1}`),
  ];
  const raw = lines.join('\n');
  const res = compactShellOutput(raw, { thresholdChars: 4000 });
  assert.equal(res.compacted, true);
  assert.ok(res.savedChars > 4000);
  assert.match(res.text, /setup line 1/);
  assert.match(res.text, /TypeError: cannot read property foo of undefined/);
  assert.match(res.text, /summary tail 40/);
});

test('resolveVerifyConfig prefers .pi/verify.json and auto-detects Node package.json', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-cg-cfg-'));
  try {
    await fs.writeFile(path.join(tmp, 'package.json'), JSON.stringify({ scripts: { test: 'node --test' } }), 'utf8');
    const autoCfg = await resolveVerifyConfig(tmp);
    assert.equal(autoCfg.command, 'node --test');
    assert.equal(autoCfg.enabled, false);

    await fs.mkdir(path.join(tmp, '.pi'), { recursive: true });
    await fs.writeFile(path.join(tmp, '.pi', 'verify.json'), JSON.stringify({ command: 'npm run verify', enabled: true }), 'utf8');
    const customCfg = await resolveVerifyConfig(tmp);
    assert.equal(customCfg.source, '.pi/verify.json');
    assert.equal(customCfg.command, 'npm run verify');
    assert.equal(customCfg.enabled, true);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('extension registers zero tools, rescues failed edit, compacts noisy bash output, and enforces bounded agent_before_settle verify gate', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-cg-ext-'));
  try {
    const filePath = path.join(tmp, 'app.js');
    await fs.writeFile(filePath, 'function hello() {\n\treturn "world";\n}\n', 'utf8');

    let verifyCalls = 0;
    const fakePi = createFakePi();
    const ext = createCodingGuardExtension({
      compactThresholdChars: 500,
      defaultVerifyEnabled: true,
      resolveVerify: async () => ({ source: 'test', command: 'node --test', enabled: true, timeoutSec: 30, maxRetries: 2 }),
      runVerify: async () => {
        verifyCalls += 1;
        return { passed: false, exitCode: 1, aborted: false, timedOut: false, durationMs: 25, output: 'FAIL test/app.test.js' };
      },
    });
    ext(fakePi);
    assert.equal(fakePi.registeredTools, 0);

    const ctx: PiContext = { cwd: tmp, ui: { notify: () => {}, setStatus: () => {} } };
    await fakePi.emit('session_start', {}, ctx);

    // 1. Failed edit gets nearest-lines rescue appended
    const rescuePatch = await fakePi.emit('tool_result', {
      toolName: 'edit',
      isError: true,
      input: { path: 'app.js', edits: [{ oldText: 'function hello() {\n  return "world";\n}', newText: 'x' }] },
      content: [{ type: 'text', text: 'Could not find exact oldText' }],
    }, ctx) as ToolResultPatch | undefined;
    const rescueText = rescuePatch?.content?.[0]?.text;
    assert.ok(rescueText);
    assert.match(rescueText, /pi-coding-guard edit rescue/);
    assert.match(rescueText, /return "world"/);

    // 2. Successful edit marks mutation; huge bash output gets compacted
    await fakePi.emit('tool_result', { toolName: 'edit', isError: false, input: { path: 'app.js' }, content: [{ type: 'text', text: 'ok' }] }, ctx);
    const bigBash = Array.from({ length: 120 }, (_, i) => (i === 60 ? 'AssertionError: expected 1 === 2' : `noise ${i} ${'a'.repeat(20)}`)).join('\n');
    const compactPatch = await fakePi.emit('tool_result', {
      toolName: 'bash',
      isError: false,
      content: [{ type: 'text', text: bigBash }],
    }, ctx) as ToolResultPatch | undefined;
    const compactText = compactPatch?.content?.[0]?.text;
    assert.ok(compactText);
    assert.match(compactText, /AssertionError: expected 1 === 2/);
    assert.ok(compactText.length < bigBash.length);

    // 3. agent_before_settle runs verify and requests continuation up to maxRetries (2), then stops
    const settle1 = await fakePi.emit('agent_before_settle', { entries: [] }, ctx) as SettlePatch | undefined;
    assert.equal(settle1?.continue, true);
    assert.ok(settle1?.entries?.[0]);
    assert.match(settle1.entries[0].content, /FAIL test\/app\.test\.js/);

    const settle2 = await fakePi.emit('agent_before_settle', { entries: [] }, ctx) as SettlePatch | undefined;
    assert.equal(settle2?.continue, true);

    const settle3 = await fakePi.emit('agent_before_settle', { entries: [] }, ctx);
    assert.equal(settle3, undefined, 'Circuit breaker must stop retrying after maxRetries');
    assert.equal(verifyCalls, 2);

    // Helper direct smoke
    const note = await buildEditRescueNote({ cwd: tmp, toolInput: { path: 'app.js', oldText: 'function hello()' } });
    assert.match(note, /closest lines in app\.js/);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('buildEditRescueNote picks the failing edit in multi-edit calls, skips binaries, and bounds large windows', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-cg-edge-'));
  try {
    const bigLines = [
      'export function firstMatch() { return 1; }',
      ...Array.from({ length: 80 }, (_, i) => `const filler_${i} = ${i};`),
      'export function secondTarget(val) {',
      '\treturn val * 2;',
      '}',
    ].join('\n');
    await fs.writeFile(path.join(tmp, 'multi.js'), bigLines, 'utf8');
    await fs.writeFile(path.join(tmp, 'bin.dat'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));

    // 1st edit matches verbatim, 2nd edit drifted -> must rescue 2nd edit, not 1st!
    const note = await buildEditRescueNote({
      cwd: tmp,
      toolInput: {
        path: 'multi.js',
        edits: [
          { oldText: 'export function firstMatch() { return 1; }', newText: 'x' },
          { oldText: 'export function secondTarget(val) {\n  return val * 3;\n}', newText: 'y' },
        ],
      },
    });
    assert.match(note, /secondTarget/);
    assert.doesNotMatch(note, /firstMatch/);

    // Binary file returns empty rescue note.
    const binNote = await buildEditRescueNote({
      cwd: tmp,
      toolInput: { path: 'bin.dat', oldText: 'PNG' },
    });
    assert.equal(binNote, '');

    // Huge oldText stays bounded to <= 30 lines and <= 3500 chars.
    const hugeMatch = findBestMatchingWindow(bigLines, bigLines);
    assert.ok(hugeMatch);
    assert.ok(hugeMatch.snippet.split('\n').length <= 30);
    assert.ok(hugeMatch.snippet.length <= 3500);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('runVerifyShellCommand handles real execution, pre-aborted signals, and session_shutdown abort propagation', async () => {
  const preAborted = new AbortController();
  preAborted.abort();
  const abortedRes = await runVerifyShellCommand({
    command: 'node -e "process.exit(0)"',
    cwd: process.cwd(),
    signal: preAborted.signal,
  });
  assert.equal(abortedRes.aborted, true);
  assert.equal(abortedRes.passed, false);

  const okRes = await runVerifyShellCommand({
    command: 'node -e "console.log(\'verify-ok\')"',
    cwd: process.cwd(),
    timeoutSec: 15,
  });
  assert.equal(okRes.passed, true);
  assert.match(okRes.output, /verify-ok/);

  // Verify session_shutdown aborts an in-flight verify command cleanly.
  let seenSignalAborted = false;
  let releaseVerify: (() => void) | undefined;
  const fakePi = createFakePi();
  const ext = createCodingGuardExtension({
    defaultVerifyEnabled: true,
    resolveVerify: async () => ({ source: 'test', command: 'npm test', enabled: true, timeoutSec: 30, maxRetries: 2 }),
    runVerify: ({ signal }) => new Promise((resolve) => {
      signal?.addEventListener('abort', () => {
        seenSignalAborted = true;
        resolve({ passed: false, exitCode: 1, aborted: true, timedOut: false, durationMs: 5, output: '' });
      }, { once: true });
      releaseVerify = () => resolve({ passed: true, exitCode: 0, aborted: false, timedOut: false, durationMs: 5, output: '' });
    }),
  });
  ext(fakePi);
  const ctx: PiContext = { cwd: process.cwd(), ui: { notify: () => {}, setStatus: () => {} } };
  await fakePi.emit('session_start', {}, ctx);
  await fakePi.emit('tool_result', { toolName: 'write', isError: false, input: { path: 'x.js' }, content: [{ type: 'text', text: 'ok' }] }, ctx);
  const settlePromise = fakePi.emit('agent_before_settle', { entries: [] }, ctx);
  await fakePi.emit('session_shutdown', {}, ctx);
  const settleRes = await settlePromise;
  if (releaseVerify) releaseVerify();
  assert.equal(seenSignalAborted, true);
  assert.equal(settleRes, undefined);
});

test('shell timeout helpers classify normal vs slow commands, honor env/CLI overrides, and format timeout rescue hints', () => {
  assert.equal(isSlowShellCommand('node --test'), false);
  assert.equal(isSlowShellCommand('pytest -q'), false);
  assert.equal(isSlowShellCommand('git commit -m "make sure tests pass"'), false, 'Plain English "make" must not trigger slow tier');
  assert.equal(isSlowShellCommand('make -j8'), true);
  assert.equal(isSlowShellCommand('cd build && make all'), true);
  assert.equal(isSlowShellCommand('npm install'), true);
  assert.equal(isSlowShellCommand('bun install --frozen-lockfile'), true);
  assert.equal(isSlowShellCommand('dotnet publish -c Release'), true);
  assert.equal(isSlowShellCommand('cargo build --release'), true);
  assert.equal(isSlowShellCommand('docker build .'), true);
  assert.equal(isSlowShellCommand('pip install -r requirements.txt'), true);

  assert.equal(resolveShellCommandTimeoutSec({ command: 'node --test' }), DEFAULT_SHELL_TIMEOUT_SEC);
  assert.equal(resolveShellCommandTimeoutSec({ command: 'npm ci && npm test' }), DEFAULT_SLOW_SHELL_TIMEOUT_SEC);
  assert.equal(resolveShellCommandTimeoutSec({ command: 'node --test', defaultTimeoutSec: 0 }), null);
  assert.equal(resolveShellCommandTimeoutSec({ command: 'npm install', defaultTimeoutSec: 300 }), 300);
  assert.equal(resolveShellCommandTimeoutSec({ command: 'npm install', defaultTimeoutSec: 30 }), 80);

  assert.equal(parseShellTimeoutSetting(undefined), DEFAULT_SHELL_TIMEOUT_SEC);
  assert.equal(parseShellTimeoutSetting('0'), 0);
  assert.equal(parseShellTimeoutSetting('off'), 0);
  assert.equal(parseShellTimeoutSetting('120'), 120);
  assert.equal(parseShellTimeoutSetting('2'), 5);
  assert.equal(parseShellTimeoutSetting('9999'), 3600);
  assert.equal(parseShellTimeoutSetting('default'), DEFAULT_SHELL_TIMEOUT_SEC);

  assert.equal(isShellTimeoutError('some output\n\nCommand timed out after 90 seconds'), true);
  assert.equal(isShellTimeoutError('Error: timeout:90'), true);
  assert.equal(isShellTimeoutError('All 12 tests passed'), false);

  const hint = buildShellTimeoutRescueNote('Command timed out after 90 seconds');
  assert.match(hint, /pi-coding-guard timeout rescue/);
  assert.match(hint, /AbortSignal/);
  // Idempotent: never duplicates marker if already appended.
  assert.equal(buildShellTimeoutRescueNote(`Command timed out after 90 seconds${hint}`), '');
});

test('tool_call injects default shell timeouts, preserves explicit model timeouts, respects env/command opt-out, and appends timeout rescue hint', async () => {
  const savedEnv = process.env.PI_CODING_GUARD_SHELL_TIMEOUT_SEC;
  try {
    delete process.env.PI_CODING_GUARD_SHELL_TIMEOUT_SEC;

    const fakePi = createFakePi();
    const ext = createCodingGuardExtension({ compactThresholdChars: 400 });
    ext(fakePi);

    const notifications: string[] = [];
    const ctx: PiContext = {
      cwd: process.cwd(),
      ui: { notify: (msg) => { notifications.push(msg); }, setStatus: () => {} },
    };
    await fakePi.emit('session_start', {}, ctx);

    // 1. Default 90s for normal bash test command when timeout is omitted.
    const normalInput: Record<string, unknown> = { command: 'node --test' };
    await fakePi.emit('tool_call', { toolName: 'bash', input: normalInput }, ctx);
    assert.equal(normalInput.timeout, 90);

    // 2. Slow 240s tier for powershell build/install command when timeout is null.
    const slowInput: Record<string, unknown> = { command: 'dotnet build -c Release', timeout: null };
    await fakePi.emit('tool_call', { toolName: 'powershell', input: slowInput }, ctx);
    assert.equal(slowInput.timeout, 240);

    // 3. Explicit timeout supplied by model is preserved untouched.
    const explicitInput: Record<string, unknown> = { command: 'node --test', timeout: 15 };
    await fakePi.emit('tool_call', { toolName: 'bash', input: explicitInput }, ctx);
    assert.equal(explicitInput.timeout, 15);

    // 4. Non-shell tools and frozen inputs are safely ignored without throwing.
    const readInput: Record<string, unknown> = { path: 'app.ts' };
    await fakePi.emit('tool_call', { toolName: 'read', input: readInput }, ctx);
    assert.equal('timeout' in readInput, false);
    const frozenInput = Object.freeze({ command: 'node --test' });
    await assert.doesNotReject(async () => {
      await fakePi.emit('tool_call', { toolName: 'bash', input: frozenInput }, ctx);
    });

    // 5. /coding-guard timeout off disables injection; /coding-guard timeout 45 re-enables at 45s.
    await fakePi.commands.get('coding-guard')?.handler('timeout off', ctx);
    const disabledInput: Record<string, unknown> = { command: 'node --test' };
    await fakePi.emit('tool_call', { toolName: 'bash', input: disabledInput }, ctx);
    assert.equal(disabledInput.timeout, undefined);

    await fakePi.commands.get('coding-guard')?.handler('timeout 45', ctx);
    const customInput: Record<string, unknown> = { command: 'node --test' };
    await fakePi.emit('tool_call', { toolName: 'bash', input: customInput }, ctx);
    assert.equal(customInput.timeout, 45);

    // 6. Timed-out bash tool_result gets rescue hint (even when combined with >threshold compaction).
    const noisyTimedOut = [
      ...Array.from({ length: 80 }, (_, i) => `test output line ${i} ${'z'.repeat(20)}`),
      'Command timed out after 90 seconds',
    ].join('\n');
    const timeoutPatch = await fakePi.emit('tool_result', {
      toolName: 'bash',
      isError: true,
      content: [{ type: 'text', text: noisyTimedOut }],
    }, ctx) as ToolResultPatch | undefined;
    const timeoutText = timeoutPatch?.content?.[0]?.text || '';
    assert.match(timeoutText, /pi-coding-guard compacted/);
    assert.match(timeoutText, /pi-coding-guard timeout rescue/);
    assert.match(timeoutText, /AbortSignal/);

    // 7. Non-error shell result mentioning "timed out" must NOT receive timeout rescue hint.
    const passPatch = await fakePi.emit('tool_result', {
      toolName: 'bash',
      isError: false,
      content: [{ type: 'text', text: '✔ handles Command timed out after 5 seconds cleanly' }],
    }, ctx);
    assert.equal(passPatch, undefined);

    // 8. PI_CODING_GUARD_SHELL_TIMEOUT_SEC=0 disables timeout injection at session_start.
    process.env.PI_CODING_GUARD_SHELL_TIMEOUT_SEC = '0';
    const envDisabledPi = createFakePi();
    createCodingGuardExtension()(envDisabledPi);
    await envDisabledPi.emit('session_start', {}, ctx);
    const envInput: Record<string, unknown> = { command: 'node --test' };
    await envDisabledPi.emit('tool_call', { toolName: 'bash', input: envInput }, ctx);
    assert.equal(envInput.timeout, undefined);
  } finally {
    if (savedEnv === undefined) delete process.env.PI_CODING_GUARD_SHELL_TIMEOUT_SEC;
    else process.env.PI_CODING_GUARD_SHELL_TIMEOUT_SEC = savedEnv;
  }
});
