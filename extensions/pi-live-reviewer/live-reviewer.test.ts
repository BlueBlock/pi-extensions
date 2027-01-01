import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

import {
  DEFAULT_MAX_DIFF_BYTES,
  DEFAULT_MAX_FILE_BYTES,
  DEFAULT_MAX_UNTRACKED_FILES,
  capDiffForReview,
  collectWorkspaceDiff,
  extractDiffHunk,
  isNoisyDiffPath,
  isSensitiveDiffPath,
  parsePorcelainZ,
  splitUnifiedDiffByFile,
  synthesizeNewFileDiff,
} from './lib/diff.ts';
import {
  DEFAULT_LANGUAGE_RULES,
  LANGUAGE_RULE_PACKS,
  detectMatchingLanguagePacks,
  formatEnabledLanguageSummary,
  parseLanguageRuleArgs,
} from './lib/languages.ts';
import { LIVE_REVIEWER_PANEL_HTML, compactPanelData } from './lib/panel-html.ts';
import type { CompactPanelData } from './lib/panel-html.ts';
import {
  appendReviewLedgerEntry,
  buildLedgerRecord,
  formatLedgerStatsMarkdown,
  readReviewLedgerSummary,
} from './lib/metrics.ts';
import { AutoSteerGuard, SingleFlightReviewQueue } from './lib/queue.ts';
import {
  applyPiJsonEvent,
  buildReviewPrompt,
  computeFindingFingerprint,
  createLiveReviewerMessageRenderer,
  formatCliStatus,
  formatFindingsForCoder,
  parseReviewResponse,
} from './lib/reviewer.ts';
import type { ToolExecutionStep } from './lib/reviewer.ts';
import { getModelExtensionArgs, getThinkingArgs, reportChildUsage, resolvePiSpawnSpec, spawnPiChild } from './lib/spawn.ts';
import { buildModelSelectOptions, createLiveReviewerExtension, extractProvider, stripModelOptionLabel, suggestReviewerModel } from './index.ts';

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T = unknown>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

type EventHandler = (payload: any, ctx: PiContext) => unknown;

interface SentMessageRecord {
  msg: PiSendMessageInput;
  opts?: PiSendMessageOptions;
}

interface FakePi extends PiExtensionAPI {
  handlers: Map<string, EventHandler[]>;
  commands: Map<string, PiCommandDefinition>;
  sentMessages: SentMessageRecord[];
  registeredTools: unknown[];
  emit: (event: string, payload: unknown, ctx: PiContext) => Promise<void>;
}

function createFakePi(): FakePi {
  const handlers = new Map<string, EventHandler[]>();
  const commands = new Map<string, PiCommandDefinition>();
  const sentMessages: SentMessageRecord[] = [];
  const registeredTools: unknown[] = [];
  return {
    handlers,
    commands,
    sentMessages,
    registeredTools,
    on(event: string, fn: EventHandler): void {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
    },
    registerCommand(name: string, spec: PiCommandDefinition): void {
      commands.set(name, spec);
    },
    registerTool(spec: unknown): void {
      registeredTools.push(spec);
    },
    sendMessage(msg: PiSendMessageInput, opts?: PiSendMessageOptions): void {
      sentMessages.push({ msg, opts });
    },
    async emit(event: string, payload: unknown, ctx: PiContext): Promise<void> {
      for (const fn of handlers.get(event) || []) {
        await fn(payload, ctx);
      }
    },
  };
}

async function runCmd(fakePi: FakePi, name: string, args: string, ctx: PiContext): Promise<void> {
  const cmd = fakePi.commands.get(name);
  assert.ok(cmd, `expected command "${name}" to be registered`);
  await cmd.handler(args, ctx);
}

function getPanelData(panel: PiChamberPanelPatch): CompactPanelData {
  assert.ok(panel.body && panel.body.data, 'expected panel.body.data');
  return panel.body.data as CompactPanelData;
}

test('diff capping filters lockfiles/binaries, prioritizes focus files, and enforces byte budget', () => {
  assert.equal(DEFAULT_MAX_DIFF_BYTES, 64 * 1024);
  assert.equal(DEFAULT_MAX_FILE_BYTES, 16 * 1024);
  assert.equal(DEFAULT_MAX_UNTRACKED_FILES, 12);
  assert.equal(isNoisyDiffPath('package-lock.json'), true);
  assert.equal(isNoisyDiffPath('assets/logo.png'), true);
  assert.equal(isNoisyDiffPath('src/auth.js'), false);

  const unifiedDiff = [
    'diff --git a/package-lock.json b/package-lock.json',
    '@@ -1 +1 @@',
    `+${'lock'.repeat(200)}`,
    'diff --git a/src/other.js b/src/other.js',
    '@@ -1 +1 @@',
    `+${'a'.repeat(1200)}`,
    'diff --git a/src/focus.js b/src/focus.js',
    '@@ -1 +1 @@',
    '+const safe = true;',
  ].join('\n');

  const res = capDiffForReview({
    unifiedDiff,
    focusFiles: ['src/focus.js'],
    maxBytes: 900,
    maxFileBytes: 600,
  });

  assert.equal(res.includedFiles[0], 'src/focus.js');
  assert.ok(res.skippedFiles.some((s) => s.includes('package-lock.json')));
  assert.equal(res.truncated, true);
  assert.ok(res.diffHash.length === 16);
  assert.match(res.diffText, /src\/focus\.js/);
  assert.match(res.diffText, /diff capped/);
});

test('parsePorcelainZ handles modified, renamed, and untracked entries and binary omission', () => {
  const raw = ' M src/a.js\0R  src/new.js\0src/old.js\0?? src/created.js\0';
  const parsed = parsePorcelainZ(raw);
  assert.deepEqual(parsed.modified, ['src/a.js', 'src/new.js']);
  assert.deepEqual(parsed.untracked, ['src/created.js']);

  const textDiff = synthesizeNewFileDiff('src/created.js', 'line1\nline2', 100);
  assert.match(textDiff, /\+line1/);
  assert.equal(splitUnifiedDiffByFile(textDiff).length, 1);

  const binDiff = synthesizeNewFileDiff('blob.dat', 'abc\0def', 100);
  assert.match(binDiff, /binary omitted/);
});

test('JSONL accumulator catches text_delta, usage, TTFT, and stopReason error on exit 0', () => {
  const st = { text: '', error: '', ttftMs: null, inputTokens: 0, outputTokens: 0, totalTokens: 0 };
  applyPiJsonEvent(st, JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: '{"summary":"ok"' } }), 95);
  applyPiJsonEvent(st, JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: '{"summary":"ok","findings":[]}' }], usage: { input: 50, output: 12, totalTokens: 62 } } }), 310);
  assert.equal(st.ttftMs, 95);
  assert.equal(st.outputTokens, 12);
  assert.equal(st.error, '');

  const errSt = { text: '', error: '', ttftMs: null, inputTokens: 0, outputTokens: 0, totalTokens: 0 };
  applyPiJsonEvent(errSt, JSON.stringify({ type: 'message_end', message: { role: 'assistant', stopReason: 'error', content: [] } }), 40);
  assert.match(errSt.error, /error/);
});

test('parseReviewResponse handles fenced JSON, sorts by severity, deduplicates, and falls back on prose', () => {
  const raw = 'Here is the review:\n```json\n' + JSON.stringify({
    summary: 'Found one SQL injection and one minor suggestion.',
    findings: [
      { severity: 'suggestion', file: 'a.js', line: 10, title: 'Simplify loop', detail: 'Use Map', fix: 'Replace array scan' },
      { severity: 'critical', file: 'db.js', line: 42, title: 'SQL injection in filter', detail: 'Interpolated input', fix: 'Use parameterized query' },
      { severity: 'CRITICAL', file: 'db.js', line: 99, title: 'SQL injection in filter', detail: 'Duplicate on shifted line', fix: 'Use parameterized query' },
    ],
  }) + '\n```';

  const parsed = parseReviewResponse(raw);
  assert.equal(parsed.parsedAsJson, true);
  assert.equal(parsed.findings.length, 2);
  assert.equal(parsed.findings[0].severity, 'critical');
  assert.equal(parsed.findings[1].severity, 'suggestion');
  assert.equal(
    computeFindingFingerprint({ severity: 'critical', file: 'db.js', line: 42, title: 'SQL injection in filter' }),
    computeFindingFingerprint({ severity: 'critical', file: 'db.js', line: 108, title: 'SQL injection in filter!' }),
  );

  const tagged = parseReviewResponse('- [CRITICAL] Missing auth check in /admin\n- [WARNING] Unclosed handle');
  assert.equal(tagged.parsedAsJson, false);
  assert.equal(tagged.findings.length, 2);
  assert.equal(tagged.findings[0].severity, 'critical');

  const lgtm = parseReviewResponse('Looks good, no issues found.');
  assert.equal(lgtm.findings.length, 0);

  const prompt = buildReviewPrompt({ diffText: '+const x = 1;', branch: 'feat/test', touchedFiles: ['a.js'] });
  assert.match(prompt, /IN-PROGRESS/i);
  assert.match(prompt, /temporary incomplete cross-file wiring/i);
});

test('SingleFlightReviewQueue aborts superseded run, never overlaps, and runs only latest diff', async () => {
  interface TestQueueJob {
    id: string;
    diffHash: string;
  }
  const runs: Array<{ id: string; hash: string }> = [];
  const completed: Array<{ id: string; result: string }> = [];
  const superseded: Array<[string, string]> = [];
  const deferreds = new Map<string, Deferred<string>>();

  const queue = new SingleFlightReviewQueue<TestQueueJob, string>({
    executor: (job, signal) => {
      const d = createDeferred<string>();
      runs.push({ id: job.id, hash: job.diffHash });
      deferreds.set(job.id, d);
      signal.addEventListener('abort', () => {
        d.reject(new Error('aborted'));
      }, { once: true });
      return d.promise;
    },
    onComplete: (result, job) => completed.push({ id: job.id, result }),
    onSuperseded: (oldJob, newJob) => superseded.push([oldJob.id, newJob.id]),
  });

  assert.equal(queue.enqueue({ id: 'r1', diffHash: 'h1' }), 'started');
  // Duplicate hash while in-flight is ignored.
  assert.equal(queue.enqueue({ id: 'r1-dup', diffHash: 'h1' }), 'deduped_in_flight');
  // Two newer diffs arrive while r1 is running -> r2 is replaced by r3!
  assert.equal(queue.enqueue({ id: 'r2', diffHash: 'h2' }), 'superseded_active');
  assert.equal(queue.enqueue({ id: 'r3', diffHash: 'h3' }), 'superseded_active');

  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));

  // Only r1 and r3 should have executed (r2 was coalesced away).
  assert.deepEqual(runs.map((r) => r.id), ['r1', 'r3']);
  assert.deepEqual(superseded, [['r1', 'r2']]);

  deferreds.get('r3')?.resolve('ok-3');
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(completed, [{ id: 'r3', result: 'ok-3' }]);
  assert.equal(queue.isRunning, false);
});

test('AutoSteerGuard enforces off-default, fingerprint dedupe, diff dedupe, cooldown, and consecutive cap reset on human input', () => {
  let clock = 100_000;
  const guard = new AutoSteerGuard({
    cooldownMs: 30_000,
    maxConsecutive: 2,
    now: () => clock,
  });

  const critA = { id: 'f1', fingerprint: 'fp-a', severity: 'critical', title: 'Bug A' };
  const critB = { id: 'f2', fingerprint: 'fp-b', severity: 'critical', title: 'Bug B' };
  const critC = { id: 'f3', fingerprint: 'fp-c', severity: 'critical', title: 'Bug C' };
  const warn1 = { id: 'f4', fingerprint: 'fp-w', severity: 'warning', title: 'Warn 1' };

  // Off by default.
  assert.equal(guard.evaluate({ mode: 'off', diffHash: 'd1', findings: [critA] }).allow, false);

  // Warning alone is never auto-sent.
  assert.equal(guard.evaluate({ mode: 'critical_only', diffHash: 'd1', findings: [warn1] }).allow, false);

  // First critical allowed.
  const first = guard.evaluate({ mode: 'critical_only', diffHash: 'd1', findings: [critA, warn1] });
  assert.equal(first.allow, true);
  assert.deepEqual(first.findings.map((f) => f.id), ['f1']);
  guard.recordSent({ diffHash: 'd1', findings: first.findings });

  // Same diff blocked.
  assert.equal(guard.evaluate({ mode: 'critical_only', diffHash: 'd1', findings: [critB] }).reason, 'diff_already_steered');

  // Cooldown blocks immediate second steer even on a new diff.
  clock += 5_000;
  assert.equal(guard.evaluate({ mode: 'critical_only', diffHash: 'd2', findings: [critB] }).reason, 'cooldown_active');

  // After cooldown, same fingerprint critA is deduped, but critB is allowed.
  clock += 30_000;
  const second = guard.evaluate({ mode: 'critical_only', diffHash: 'd2', findings: [critA, critB] });
  assert.equal(second.allow, true);
  assert.deepEqual(second.findings.map((f) => f.id), ['f2']);
  guard.recordSent({ diffHash: 'd2', findings: second.findings });

  // Consecutive cap (2) now triggers circuit breaker.
  clock += 60_000;
  const capped = guard.evaluate({ mode: 'critical_only', diffHash: 'd3', findings: [critC] });
  assert.equal(capped.allow, false);
  assert.equal(capped.reason, 'max_consecutive_reached');

  // Human input resets the consecutive circuit breaker (while keeping fingerprint dedupe!).
  guard.noteHumanInput();
  const afterHuman = guard.evaluate({ mode: 'critical_only', diffHash: 'd3', findings: [critA, critC] });
  assert.equal(afterHuman.allow, true);
  assert.deepEqual(afterHuman.findings.map((f) => f.id), ['f3']);
});

test('resolvePiSpawnSpec resolves Windows managed CLI without cmd.exe and falls back cleanly', () => {
  const winAgent = 'C:\\Users\\tester\\.pi\\agent';
  const curFile = path.join(winAgent, 'install', 'current-version');
  const pkgJson = path.join(winAgent, 'install', 'releases', '1.5.0', 'node_modules', '@earendil-works', 'pi-coding-agent', 'package.json');
  const cliJs = path.resolve(path.dirname(pkgJson), 'dist/cli.js');
  const files = new Map([
    [curFile, '1.5.0\n'],
    [pkgJson, JSON.stringify({ bin: { pi: 'dist/cli.js' } })],
    [cliJs, '// cli'],
  ]);

  const spec = resolvePiSpawnSpec({
    platform: 'win32',
    env: { PI_CODING_AGENT_DIR: winAgent },
    execPath: 'C:\\Program Files\\nodejs\\node.exe',
    versions: { node: '22.14.0' },
    existsSync: (p) => files.has(String(p)),
    readFileSync: (p) => files.get(String(p)) ?? '',
  });
  assert.equal(spec.usesCmd, false);
  assert.equal(spec.command, 'C:\\Program Files\\nodejs\\node.exe');
  assert.deepEqual(spec.argsPrefix, [cliJs]);
  assert.deepEqual(spec.envOverrides, {});

  // Under packaged Electron on clean Windows (no system `node` on PATH), reuse
  // process.execPath with ELECTRON_RUN_AS_NODE=1 for both managed CLI and launcher.
  const electronExe = 'C:\\Program Files\\PiChamber Desktop\\PiChamber Desktop.exe';
  const electronCli = resolvePiSpawnSpec({
    platform: 'win32',
    env: { PI_CODING_AGENT_DIR: winAgent },
    execPath: electronExe,
    versions: { node: '22.14.0', electron: '35.0.0' },
    existsSync: (p) => files.has(String(p)),
    readFileSync: (p) => files.get(String(p)) ?? '',
  });
  assert.equal(electronCli.usesCmd, false);
  assert.equal(electronCli.command, electronExe);
  assert.deepEqual(electronCli.argsPrefix, [cliJs]);
  assert.deepEqual(electronCli.envOverrides, { ELECTRON_RUN_AS_NODE: '1' });

  const launcherJs = path.join(winAgent, 'bin', 'pi-launcher.js');
  const electronLauncher = resolvePiSpawnSpec({
    platform: 'win32',
    env: { PI_CODING_AGENT_DIR: winAgent },
    execPath: electronExe,
    versions: { node: '22.14.0', electron: '35.0.0' },
    existsSync: (p) => String(p) === launcherJs,
    readFileSync: () => '',
  });
  assert.equal(electronLauncher.usesCmd, false);
  assert.equal(electronLauncher.command, electronExe);
  assert.deepEqual(electronLauncher.argsPrefix, [launcherJs]);
  assert.deepEqual(electronLauncher.envOverrides, { ELECTRON_RUN_AS_NODE: '1' });

  // Non-Electron unknown embedder still falls back to `node` without Electron env.
  const nonElectron = resolvePiSpawnSpec({
    platform: 'win32',
    env: { PI_CODING_AGENT_DIR: winAgent },
    execPath: 'C:\\CustomHost\\host.exe',
    versions: { node: '22.14.0' },
    existsSync: (p) => String(p) === launcherJs,
    readFileSync: () => '',
  });
  assert.equal(nonElectron.command, 'node');
  assert.deepEqual(nonElectron.envOverrides, {});

  const fallbackWin = resolvePiSpawnSpec({
    platform: 'win32',
    env: { ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
    versions: { electron: '35.0.0' },
    existsSync: () => false,
  });
  assert.equal(fallbackWin.usesCmd, true);
  assert.equal(fallbackWin.command, 'C:\\Windows\\System32\\cmd.exe');
  assert.deepEqual(fallbackWin.envOverrides, {});

  const posix = resolvePiSpawnSpec({
    platform: 'linux',
    env: {},
    existsSync: () => false,
  });
  assert.equal(posix.command, 'pi');
  assert.equal(posix.usesCmd, false);
  assert.deepEqual(posix.envOverrides, {});
});

test('spawnPiChild propagates envOverrides and normalizes case-variant keys', async () => {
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

  const out = await new Promise<string>((resolve, reject) => {
    let stdout = '';
    child.stdout?.on('data', (c: Buffer) => { stdout += c.toString('utf8'); });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve(stdout);
      else reject(new Error(`child exited ${code}`));
    });
  });
  assert.equal(out, '1');
});

test('panel HTML and compacted payload stay strictly offline and well under 256 KB', () => {
  assert.doesNotMatch(LIVE_REVIEWER_PANEL_HTML, /https?:\/\//i);
  assert.match(LIVE_REVIEWER_PANEL_HTML, /createElement\('pc-working'\)/);
  assert.match(LIVE_REVIEWER_PANEL_HTML, /createElement\('pc-status'\)/);
  assert.match(LIVE_REVIEWER_PANEL_HTML, /pichamber\.run/);
  assert.match(LIVE_REVIEWER_PANEL_HTML, /live-review-rules/);

  // Verify embedded panel script parses with zero syntax errors.
  const scriptMatch = /<script>([\s\S]*?)<\/script>/.exec(LIVE_REVIEWER_PANEL_HTML);
  assert.ok(scriptMatch && scriptMatch[1]);
  assert.doesNotThrow(() => new Function(scriptMatch[1]));

  const hugeFindings = Array.from({ length: 40 }, (_, i) => ({
    id: `f-${i}`,
    severity: 'warning',
    file: 'src/long.js',
    line: i + 1,
    title: 't'.repeat(300),
    detail: 'd'.repeat(5000),
    fix: 'x'.repeat(2000),
  }));
  const data = compactPanelData({ enabled: true, findings: hugeFindings });
  const totalBytes = Buffer.byteLength(LIVE_REVIEWER_PANEL_HTML, 'utf8') + Buffer.byteLength(JSON.stringify(data), 'utf8');
  assert.ok(totalBytes < 160 * 1024, `expected payload < 160 KB, got ${totalBytes}`);
});

test('PiChamber mode wires composer menu, form initial values, panel badge/attention, and opt-in auto-send loop guard', async () => {
  const savedPiChamber = globalThis.pichamber;
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-lr-pc-'));
  const cfgPath = path.join(tmpDir, 'cfg.json');
  const controls: PiChamberControlConfig[] = [];
  const panels: PiChamberPanelPatch[] = [];
  const cards: PiChamberCardConfig[] = [];
  let formFieldsSeen: PiChamberFormField[] = [];

  globalThis.pichamber = {
    apiVersion: 1,
    control: async (_ctx, ctrl) => { controls.push(ctrl); },
    panel: async (_ctx, panel) => { panels.push(panel); },
    card: async (_ctx, card) => { cards.push(card); },
    form: async (_ctx, _title, fields) => {
      formFieldsSeen = fields;
      return {
        enabled: 'true',
        reviewerModel: 'gpu-b/reviewer-2',
        triggerMode: 'turn_end',
        debounceSec: '6',
        toolMode: 'diff_only',
        autoSend: 'critical_only',
      };
    },
  };

  try {
    const fakePi = createFakePi();
    const ctx: PiContext = {
      cwd: tmpDir,
      model: { provider: 'gpu-a', id: 'coder-1' },
      sessionManager: { getSessionId: () => 'sess-pc', getSessionFile: () => 'sess-pc.jsonl' },
      isIdle: () => false,
      ui: { notify: () => {}, setStatus: () => {} },
    };

    let hashSeq = 0;
    const ext = createLiveReviewerExtension({
      configPath: cfgPath,
      autoSteerCooldownMs: 0,
      maxConsecutiveAutoSteers: 1,
      collectDiff: async () => ({
        diffText: `diff --git a/a.js b/a.js\n+const v = ${++hashSeq};`,
        diffHash: `dh-${hashSeq}`,
        includedFiles: ['a.js'],
        skippedFiles: [],
        truncated: false,
        byteLength: 40,
        totalRawBytes: 40,
        isGitRepo: true,
        branch: 'main',
      }),
      runReviewer: async () => ({
        text: JSON.stringify({
          summary: 'Critical issue',
          findings: [
            { severity: 'critical', file: 'a.js', line: 1, title: `Crit #${hashSeq}`, detail: 'Real bug', fix: 'Fix it' },
          ],
        }),
        durationMs: 120,
        ttftMs: 40,
        inputTokens: 10,
        outputTokens: 10,
        totalTokens: 20,
        tokPerSec: 83.3,
      }),
    });

    ext(fakePi);
    await fakePi.emit('session_start', {}, ctx);
    assert.equal(controls[0].kind, 'menu');
    assert.equal(controls[0].label, 'Live Review');
    assert.equal(controls[0].items?.find((i) => i.id === 'toggle')?.label, 'Enable Live Review');
    assert.equal(controls[0].items?.find((i) => i.id === 'review-now')?.disabled, true);
    assert.equal(panels[0].id, 'live-reviewer');
    assert.equal(panels[0].badge, 'Off');

    // Toggle on without model opens form; verify every field uses `initial` (not `defaultValue`).
    await runCmd(fakePi, 'live-review-toggle', '', ctx);
    assert.ok(Array.isArray(formFieldsSeen) && formFieldsSeen.length >= 5);
    for (const f of formFieldsSeen) {
      assert.equal('defaultValue' in f, false, `form field ${f.id} must use initial, not defaultValue`);
    }
    const enabledCtrl = controls[controls.length - 1];
    assert.equal(enabledCtrl.kind, 'menu');
    assert.equal(enabledCtrl.label, 'Live Review: On');
    assert.equal(enabledCtrl.items?.find((i) => i.id === 'toggle')?.label, 'Pause Live Review');

    // First edit + turn_end triggers auto-send Critical (steer since not idle).
    // Since auto-send already injected the Critical into chat, no duplicate card is emitted.
    await fakePi.emit('tool_result', { toolName: 'edit', isError: false, input: { path: 'a.js' } }, ctx);
    await fakePi.emit('turn_end', {}, ctx);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(fakePi.sentMessages.length, 1);
    assert.equal(fakePi.sentMessages[0].opts?.deliverAs, 'steer');
    assert.equal(cards.length, 0);
    const latestPanel = panels[panels.length - 1];
    assert.equal(latestPanel.attention, 'error');
    assert.equal(latestPanel.badge, '1 crit');
    const critCtrl = controls[controls.length - 1];
    assert.equal(critCtrl.label, 'Live Review (1 crit)');
    assert.equal(critCtrl.items?.find((i) => i.id === 'send-critical')?.command, 'live-review-send all-critical');

    // Second edit + turn_end without human input hits consecutive cap (1) -> does NOT auto-send,
    // and now surfaces the Critical chat card so the user can inspect or send manually!
    await fakePi.emit('tool_result', { toolName: 'edit', isError: false, input: { path: 'a.js' } }, ctx);
    await fakePi.emit('turn_end', {}, ctx);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(fakePi.sentMessages.length, 1);
    assert.equal(getPanelData(panels[panels.length - 1]).autoPausedByCap, true);
    assert.equal(cards.length, 1);
    assert.deepEqual(cards[0].actions?.[0]?.open, { panel: 'live-reviewer' });
  } finally {
    globalThis.pichamber = savedPiChamber;
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('extension registers zero LLM tools, honors saved opt-out prefs, supports plain Pi CLI fallback, and injects findings via pi.sendMessage', async () => {
  const savedPiChamber = globalThis.pichamber;
  const livenessSym = Symbol.for('@agegr/pi-web/session-liveness/v1');
  const globalRecord = globalThis as Record<symbol, unknown>;
  const savedRegistry = globalRecord[livenessSym];
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-lr-test-'));
  const cfgPath = path.join(tmpDir, 'cfg.json');
  await fs.writeFile(cfgPath, JSON.stringify({
    defaultEnabled: false,
    autoSend: 'off',
  }), 'utf8');

  let livenessReleased = false;
  let livenessActiveFn: (() => boolean) | null = null;
  globalThis.pichamber = undefined;
  const mockRegistry: PiSessionLivenessRegistry = {
    version: 1,
    register(entry) {
      livenessActiveFn = entry.isActive;
      return () => { livenessReleased = true; };
    },
  };
  globalRecord[livenessSym] = mockRegistry;

  try {
    const fakePi = createFakePi();
    const notifications: Array<{ msg: string; type?: string }> = [];
    const statuses: Array<{ key: string; text: string | undefined }> = [];
    const ctx: PiContext = {
      cwd: tmpDir,
      model: { provider: 'gpu-a', id: 'coder-1' },
      modelRegistry: {
        getAvailable: () => [
          { provider: 'gpu-a', id: 'coder-1' },
          { provider: 'gpu-b', id: 'reviewer-2' },
        ],
      },
      sessionManager: { getSessionId: () => 'sess-1', getSessionFile: () => 'sess-1.jsonl' },
      isIdle: () => true,
      ui: {
        notify: (msg, type) => { notifications.push({ msg, type }); },
        setStatus: (key, text) => { statuses.push({ key, text }); },
        input: async () => 'gpu-b/reviewer-2',
        select: async (_title, opts) => opts[opts.length - 1],
      },
    };

    assert.equal(extractProvider('gpu-b/reviewer-2'), 'gpu-b');
    assert.equal(suggestReviewerModel(ctx), 'gpu-b/reviewer-2');

    let reviewCalls = 0;
    const ext = createLiveReviewerExtension({
      configPath: cfgPath,
      collectDiff: async () => ({
        diffText: 'diff --git a/app.js b/app.js\n+eval(userInput);',
        diffHash: 'hash-1',
        includedFiles: ['app.js'],
        skippedFiles: [],
        truncated: false,
        byteLength: 48,
        totalRawBytes: 48,
        isGitRepo: true,
        branch: 'main',
      }),
      runReviewer: async () => {
        reviewCalls += 1;
        return {
          text: JSON.stringify({
            summary: 'Dangerous eval detected.',
            findings: [
              { severity: 'critical', file: 'app.js', line: 1, title: 'Arbitrary code execution via eval', detail: 'eval runs user input', fix: 'Use JSON.parse' },
            ],
          }),
          durationMs: 420,
          ttftMs: 110,
          inputTokens: 100,
          outputTokens: 40,
          totalTokens: 140,
          tokPerSec: 95.2,
        };
      },
    });

    ext(fakePi);
    assert.equal(fakePi.registeredTools.length, 0);

    await fakePi.emit('session_start', {}, ctx);
    assert.equal(typeof livenessActiveFn, 'function');
    const checkLiveness: () => boolean = livenessActiveFn!;
    assert.equal(checkLiveness(), false);

    // Saved defaultEnabled=false: edits + turn_end do NOT trigger reviewer.
    await fakePi.emit('tool_result', { toolName: 'edit', isError: false, input: { path: 'app.js' } }, ctx);
    await fakePi.emit('turn_end', {}, ctx);
    assert.equal(reviewCalls, 0);

    // Configure via /live-review + enable on (selects 'off' for human-in-the-loop).
    await runCmd(fakePi, 'live-review', 'on', ctx);
    await fakePi.emit('tool_result', { toolName: 'edit', isError: false, input: { path: 'app.js' } }, ctx);
    await fakePi.emit('turn_end', {}, ctx);
    await new Promise((r) => setTimeout(r, 30));

    assert.equal(reviewCalls, 1);
    // Human-in-the-loop opt-out: NOT auto-sent, only notified in CLI!
    assert.equal(fakePi.sentMessages.length, 0);
    assert.ok(notifications.some((n) => n.msg.includes('1 Critical')));
    assert.ok(statuses.some((s) => s.text && s.text.includes('1 crit')));

    // Human clicks/runs send all-critical while idle -> omits deliverAs so Pi starts a turn immediately!
    await runCmd(fakePi, 'live-review-send', 'all-critical', ctx);
    assert.equal(fakePi.sentMessages.length, 1);
    assert.equal(fakePi.sentMessages[0].msg.customType, 'pi-live-reviewer');
    assert.match(fakePi.sentMessages[0].msg.content, /Arbitrary code execution via eval/);
    assert.ok(fakePi.sentMessages[0].opts);
    assert.equal(fakePi.sentMessages[0].opts.triggerTurn, true);
    assert.equal('deliverAs' in fakePi.sentMessages[0].opts, false);
    assert.equal(fakePi.sentMessages[0].opts.deliverAs, undefined);

    // Format helper sanity check.
    assert.match(formatFindingsForCoder([{ severity: 'critical', file: 'a.js', line: 5, title: 'T', detail: 'D', fix: 'F' }]), /a\.js:5/);

    // Clean shutdown releases liveness and clears CLI status.
    await fakePi.emit('session_shutdown', {}, ctx);
    assert.equal(livenessReleased, true);
    assert.equal(statuses[statuses.length - 1].text, undefined);
  } finally {
    globalThis.pichamber = savedPiChamber;
    globalRecord[livenessSym] = savedRegistry;
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('fresh dual-provider session defaults to auto-enabled + autoSend critical_only, skips Q&A turns, hops provider on model_select, and respects manual pause', async () => {
  const savedPiChamber = globalThis.pichamber;
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-lr-auto-'));
  const cfgPath = path.join(tmpDir, 'cfg.json');
  const controls: PiChamberControlConfig[] = [];
  const panels: PiChamberPanelPatch[] = [];
  globalThis.pichamber = {
    apiVersion: 1,
    control: async (_ctx, ctrl) => { controls.push(ctrl); },
    panel: async (_ctx, panel) => { panels.push(panel); },
  };

  try {
    const fakePi = createFakePi();
    const ctx: PiContext = {
      cwd: tmpDir,
      model: { provider: 'provider-a', id: 'coder-30b' },
      modelRegistry: {
        getAvailable: () => [
          { provider: 'provider-a', id: 'coder-30b' },
          { provider: 'provider-b', id: 'reviewer-35b' },
        ],
      },
      sessionManager: { getSessionId: () => 'sess-auto', getSessionFile: () => 'sess-auto.jsonl' },
      isIdle: () => true,
      ui: { notify: () => {}, setStatus: () => {} },
    };

    const modelsUsed: string[] = [];
    const ext = createLiveReviewerExtension({
      configPath: cfgPath,
      collectDiff: async () => ({
        diffText: 'diff --git a/ssrf.mjs b/ssrf.mjs\n+fetch(userUrl);',
        diffHash: 'ssrf-hash-1',
        includedFiles: ['ssrf.mjs'],
        skippedFiles: [],
        truncated: false,
        byteLength: 48,
        totalRawBytes: 48,
        isGitRepo: true,
        branch: 'main',
      }),
      runReviewer: async ({ reviewerModel }) => {
        modelsUsed.push(reviewerModel);
        return {
          text: JSON.stringify({
            summary: 'SSRF vulnerability detected.',
            findings: [
              { severity: 'critical', file: 'ssrf.mjs', line: 1, title: 'Unvalidated fetch SSRF', detail: 'Fetches arbitrary URL', fix: 'Validate host and block private IPs' },
            ],
          }),
          durationMs: 80,
          ttftMs: 25,
          inputTokens: 40,
          outputTokens: 30,
          totalTokens: 70,
          tokPerSec: 120,
        };
      },
    });

    ext(fakePi);
    await fakePi.emit('session_start', {}, ctx);

    // Zero config: auto-enabled on separate provider with autonomous Critical delivery!
    assert.equal(controls[0].label, 'Live Review: On');
    assert.equal(panels[0].badge, 'On');
    assert.equal(getPanelData(panels[0]).reviewerModel, 'provider-b/reviewer-35b');
    assert.equal(getPanelData(panels[0]).autoSend, 'critical_only');

    // Non-mutating Q&A turn incurs zero review calls.
    await fakePi.emit('turn_end', {}, ctx);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(modelsUsed.length, 0);

    // Mutating turn automatically triggers shadow review and auto-sends Critical while idle!
    await fakePi.emit('tool_result', { toolName: 'write', isError: false, input: { path: 'ssrf.mjs' } }, ctx);
    await fakePi.emit('turn_end', {}, ctx);
    await new Promise((r) => setTimeout(r, 30));
    assert.deepEqual(modelsUsed, ['provider-b/reviewer-35b']);
    assert.equal(fakePi.sentMessages.length, 1);
    assert.deepEqual(fakePi.sentMessages[0].opts, { triggerTurn: true });

    // Switching coder onto provider-b seamlessly hops the auto-picked reviewer to provider-a!
    ctx.model = { provider: 'provider-b', id: 'reviewer-35b' };
    await fakePi.emit('model_select', {}, ctx);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(getPanelData(panels[panels.length - 1]).reviewerModel, 'provider-a/coder-30b');
    assert.equal(getPanelData(panels[panels.length - 1]).sameProviderWarning, false);

    // Manual pause sticks across subsequent model_select events!
    await runCmd(fakePi, 'live-review-toggle', '', ctx);
    assert.equal(controls[controls.length - 1].label, 'Live Review');
    ctx.model = { provider: 'provider-a', id: 'coder-30b' };
    await fakePi.emit('model_select', {}, ctx);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(getPanelData(panels[panels.length - 1]).enabled, false);
  } finally {
    globalThis.pichamber = savedPiChamber;
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('single-provider fresh session stays paused, and legacy saved configs preserve explicit autoSend=off or defaultEnabled=false', async () => {
  const savedPiChamber = globalThis.pichamber;
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-lr-prefs-'));
  const panels: PiChamberPanelPatch[] = [];
  globalThis.pichamber = {
    apiVersion: 1,
    control: async () => {},
    panel: async (_ctx, panel) => { panels.push(panel); },
  };

  try {
    // 1. Fresh single-provider machine -> never auto-picks same-provider model; stays paused.
    const singleCfg = path.join(tmpDir, 'single.json');
    const singlePi = createFakePi();
    const singleCtx: PiContext = {
      cwd: tmpDir,
      model: { provider: 'local', id: 'model-a' },
      modelRegistry: {
        getAvailable: () => [
          { provider: 'local', id: 'model-a' },
          { provider: 'local', id: 'model-b' },
        ],
      },
      ui: { notify: () => {}, setStatus: () => {} },
    };
    assert.equal(suggestReviewerModel(singleCtx, { requireDifferentProvider: true }), '');
    assert.equal(suggestReviewerModel(singleCtx, { requireDifferentProvider: false }), 'local/model-b');
    createLiveReviewerExtension({ configPath: singleCfg })(singlePi);
    await singlePi.emit('session_start', {}, singleCtx);
    assert.equal(getPanelData(panels[panels.length - 1]).enabled, false);
    assert.equal(getPanelData(panels[panels.length - 1]).reviewerModel, '');
    assert.equal(getPanelData(panels[panels.length - 1]).autoSend, 'critical_only');

    // 2. Legacy v1.0.x config with saved reviewerModel + autoSend='off' (no defaultEnabled)
    //    -> auto-enables with saved reviewerModel AND strictly honors autoSend='off'.
    const legacyCfg = path.join(tmpDir, 'legacy.json');
    await fs.writeFile(legacyCfg, JSON.stringify({
      reviewerModel: 'gpu-b/saved-rev',
      autoSend: 'off',
    }), 'utf8');
    const legacyPi = createFakePi();
    createLiveReviewerExtension({ configPath: legacyCfg })(legacyPi);
    await legacyPi.emit('session_start', {}, singleCtx);
    assert.equal(getPanelData(panels[panels.length - 1]).enabled, true);
    assert.equal(getPanelData(panels[panels.length - 1]).reviewerModel, 'gpu-b/saved-rev');
    assert.equal(getPanelData(panels[panels.length - 1]).autoSend, 'off');

    // 3. Explicit defaultEnabled=false with saved reviewerModel (no autoSend)
    //    -> stays paused AND defaults autoSend='critical_only'.
    const optOutCfg = path.join(tmpDir, 'optout.json');
    await fs.writeFile(optOutCfg, JSON.stringify({
      reviewerModel: 'gpu-b/saved-rev',
      defaultEnabled: false,
    }), 'utf8');
    const optOutPi = createFakePi();
    createLiveReviewerExtension({ configPath: optOutCfg })(optOutPi);
    await optOutPi.emit('session_start', {}, singleCtx);
    assert.equal(getPanelData(panels[panels.length - 1]).enabled, false);
    assert.equal(getPanelData(panels[panels.length - 1]).reviewerModel, 'gpu-b/saved-rev');
    assert.equal(getPanelData(panels[panels.length - 1]).autoSend, 'critical_only');
  } finally {
    globalThis.pichamber = savedPiChamber;
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('sendFindingsToCoder omits deliverAs when idle and uses followUp/steer only while streaming', async () => {
  const savedPiChamber = globalThis.pichamber;
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-lr-idle-'));
  const cfgPath = path.join(tmpDir, 'cfg.json');
  globalThis.pichamber = {
    apiVersion: 1,
    control: async () => {},
    panel: async () => {},
    form: async () => ({
      enabled: 'true',
      reviewerModel: 'gpu-b/reviewer-2',
      triggerMode: 'turn_end',
      debounceSec: '6',
      toolMode: 'diff_only',
      autoSend: 'critical_only',
    }),
  };

  try {
    const fakePi = createFakePi();
    let idleFlag = true;
    const ctx: PiContext = {
      cwd: tmpDir,
      model: { provider: 'gpu-a', id: 'coder-1' },
      sessionManager: { getSessionId: () => 'sess-idle', getSessionFile: () => 'sess-idle.jsonl' },
      isIdle: () => idleFlag,
      ui: { notify: () => {}, setStatus: () => {} },
    };

    let seq = 0;
    const ext = createLiveReviewerExtension({
      configPath: cfgPath,
      autoSteerCooldownMs: 0,
      maxConsecutiveAutoSteers: 5,
      collectDiff: async () => ({
        diffText: `diff --git a/x.js b/x.js\n+const v = ${++seq};`,
        diffHash: `idle-dh-${seq}`,
        includedFiles: ['x.js'],
        skippedFiles: [],
        truncated: false,
        byteLength: 32,
        totalRawBytes: 32,
        isGitRepo: true,
        branch: 'main',
      }),
      runReviewer: async () => ({
        text: JSON.stringify({
          summary: 'Critical issue',
          findings: [
            { severity: 'critical', file: 'x.js', line: 1, title: `Idle Crit #${seq}`, detail: 'Bug', fix: 'Fix' },
          ],
        }),
        durationMs: 50,
        ttftMs: 20,
        inputTokens: 10,
        outputTokens: 10,
        totalTokens: 20,
        tokPerSec: 100,
      }),
    });

    ext(fakePi);
    await fakePi.emit('session_start', {}, ctx);
    await runCmd(fakePi, 'live-review-config', '', ctx);

    // 1. Auto-send Critical while idle -> triggerTurn: true, NO deliverAs (never 'nextTurn').
    idleFlag = true;
    await runCmd(fakePi, 'live-review-now', '', ctx);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(fakePi.sentMessages.length, 1);
    assert.deepEqual(fakePi.sentMessages[0].opts, { triggerTurn: true });

    // 2. Manual "Send to coder" while idle -> triggerTurn: true, NO deliverAs.
    await runCmd(fakePi, 'live-review-send', 'all-critical', ctx);
    assert.equal(fakePi.sentMessages.length, 2);
    assert.deepEqual(fakePi.sentMessages[1].opts, { triggerTurn: true });

    // 3. Manual "Send to coder" while streaming -> deliverAs: 'followUp'.
    idleFlag = false;
    await runCmd(fakePi, 'live-review-send', 'all-critical', ctx);
    assert.equal(fakePi.sentMessages.length, 3);
    assert.deepEqual(fakePi.sentMessages[2].opts, { triggerTurn: true, deliverAs: 'followUp' });

    // 4. Auto-send Critical while streaming -> deliverAs: 'steer'.
    await runCmd(fakePi, 'live-review-now', '', ctx);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(fakePi.sentMessages.length, 4);
    assert.deepEqual(fakePi.sentMessages[3].opts, { triggerTurn: true, deliverAs: 'steer' });
  } finally {
    globalThis.pichamber = savedPiChamber;
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('Critical-only chat card opens Live Reviewer panel, updates in place on send/clear, and preserves warnings on dismiss all-critical', async () => {
  const savedPiChamber = globalThis.pichamber;
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-lr-card-'));
  const cfgPath = path.join(tmpDir, 'cfg.json');
  const controls: PiChamberControlConfig[] = [];
  const panels: PiChamberPanelPatch[] = [];
  const cards: PiChamberCardConfig[] = [];

  globalThis.pichamber = {
    apiVersion: 1,
    control: async (_ctx, ctrl) => { controls.push(ctrl); },
    panel: async (_ctx, panel) => { panels.push(panel); },
    card: async (_ctx, card) => { cards.push(card); },
    form: async () => ({
      enabled: 'true',
      reviewerModel: 'gpu-b/reviewer-2',
      triggerMode: 'turn_end',
      debounceSec: '6',
      toolMode: 'diff_only',
      autoSend: 'off',
    }),
  };

  try {
    const fakePi = createFakePi();
    const ctx: PiContext = {
      cwd: tmpDir,
      model: { provider: 'gpu-a', id: 'coder-1' },
      sessionManager: { getSessionId: () => 'sess-card', getSessionFile: () => 'sess-card.jsonl' },
      isIdle: () => true,
      ui: { notify: () => {}, setStatus: () => {} },
    };

    const responses = [
      // Run 1: Warning only -> must emit ZERO chat cards.
      {
        summary: 'Only a minor warning.',
        findings: [{ severity: 'warning', file: 'a.js', line: 3, title: 'Unused temp var', detail: 'Unused', fix: 'Remove' }],
      },
      // Run 2: Critical + Warning -> emits Critical chat card with Open Live Reviewer + Send + Dismiss Critical.
      {
        summary: 'Found path traversal bug.',
        findings: [
          { severity: 'critical', file: 'export.js', line: 12, title: 'Path traversal in output path', detail: 'Unsanitized ../', fix: 'Resolve inside base dir' },
          { severity: 'warning', file: 'export.js', line: 40, title: 'Missing error log', detail: 'Swallowed catch', fix: 'Log error' },
        ],
      },
      // Run 3: Clean follow-up -> updates existing Critical card in place to cleared.
      {
        summary: 'All clean after fix.',
        findings: [],
      },
      // Run 4: Later new Critical incident -> allocates a NEW card ID at bottom of chat.
      {
        summary: 'New command injection.',
        findings: [
          { severity: 'critical', file: 'shell.js', line: 7, title: 'Command injection', detail: 'Unsanitized arg', fix: 'Use execFile' },
          { severity: 'warning', file: 'shell.js', line: 19, title: 'Timeout missing', detail: 'No timeout', fix: 'Add timeout' },
        ],
      },
    ];
    let runIdx = 0;
    let fakeNow = 1_700_000_000_000;

    const ext = createLiveReviewerExtension({
      configPath: cfgPath,
      now: () => {
        fakeNow += 1000;
        return fakeNow;
      },
      collectDiff: async () => ({
        diffText: `diff --git a/f.js b/f.js\n+const step = ${runIdx};`,
        diffHash: `card-dh-${runIdx}`,
        includedFiles: ['f.js'],
        skippedFiles: [],
        truncated: false,
        byteLength: 32,
        totalRawBytes: 32,
        isGitRepo: true,
        branch: 'main',
      }),
      runReviewer: async () => {
        const next = responses[runIdx++];
        return {
          text: JSON.stringify(next),
          durationMs: 60,
          ttftMs: 20,
          inputTokens: 10,
          outputTokens: 15,
          totalTokens: 25,
          tokPerSec: 120,
        };
      },
    });

    ext(fakePi);
    await fakePi.emit('session_start', {}, ctx);
    await runCmd(fakePi, 'live-review-config', '', ctx);

    // Run 1: Warning only -> no chat card, composer menu reflects warning count cleanly.
    await runCmd(fakePi, 'live-review-now', '', ctx);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(cards.length, 0);
    assert.equal(controls[controls.length - 1].label, 'Live Review (1 warn)');
    assert.equal(controls[controls.length - 1].items?.some((i) => i.id === 'send-critical'), false);

    // Run 2: Critical + Warning -> 1 Critical chat card emitted with clickable `items` block.
    await runCmd(fakePi, 'live-review-now', '', ctx);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(cards.length, 1);
    const firstCard = cards[0];
    assert.match(firstCard.id, /^[a-z0-9][a-z0-9._-]{0,63}$/);
    assert.match(firstCard.title, /1 Critical finding/);
    assert.equal(Array.isArray(firstCard.blocks), true);
    assert.ok(firstCard.blocks && firstCard.blocks[0]);
    assert.equal(firstCard.blocks[0].component, 'items');
    const cardItems = firstCard.blocks[0].props.items as Array<{
      meta: string;
      status: { tone: string };
    }>;
    assert.equal(cardItems.length, 1);
    assert.equal(cardItems[0].status.tone, 'error');
    assert.equal(cardItems[0].meta, 'export.js:12');
    assert.ok(firstCard.actions);
    assert.deepEqual(firstCard.actions[0], { label: 'Open Live Reviewer', open: { panel: 'live-reviewer' }, icon: 'eye' });
    assert.equal(firstCard.actions[1].command, 'live-review-send');
    assert.equal(firstCard.actions[1].args, 'all-critical');
    assert.equal(firstCard.actions[2].command, 'live-review-dismiss');
    assert.equal(firstCard.actions[2].args, 'all-critical');

    // Every emitted composer control conforms to PiChamber API v1 constraints.
    for (const ctrl of controls) {
      assert.equal(ctrl.kind, 'menu');
      assert.ok(ctrl.label.length <= 40);
      assert.ok(Array.isArray(ctrl.items) && ctrl.items.length >= 1 && ctrl.items.length <= 12);
      for (const item of ctrl.items) {
        if (item.separator) continue;
        assert.ok(item.id);
        assert.ok(item.label);
        assert.match(item.id, /^[a-z0-9][a-z0-9-]{0,39}$/);
        assert.ok(item.label.length <= 40);
      }
    }

    // Sending Critical updates the SAME card ID in place to "sent to coder".
    await runCmd(fakePi, 'live-review-send', 'all-critical', ctx);
    assert.equal(cards.length, 2);
    assert.equal(cards[1].id, firstCard.id);
    assert.match(cards[1].title, /sent to coder/);
    assert.equal(cards[1].actions?.length, 1);
    assert.deepEqual(cards[1].actions?.[0]?.open, { panel: 'live-reviewer' });

    // Run 3: Clean review updates the SAME card ID in place to cleared.
    await runCmd(fakePi, 'live-review-now', '', ctx);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(cards.length, 3);
    assert.equal(cards[2].id, firstCard.id);
    assert.match(cards[2].title, /cleared/);

    // Run 4: Later Critical incident allocates a brand-new card ID.
    await runCmd(fakePi, 'live-review-now', '', ctx);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(cards.length, 4);
    const secondCard = cards[3];
    assert.notEqual(secondCard.id, firstCard.id);

    // Dismissing only Critical clears the Critical card while preserving the Warning finding!
    await runCmd(fakePi, 'live-review-dismiss', 'all-critical', ctx);
    assert.equal(cards.length, 5);
    assert.equal(cards[4].id, secondCard.id);
    assert.match(cards[4].title, /cleared/);
    assert.equal(panels[panels.length - 1].badge, '1 warn');
  } finally {
    globalThis.pichamber = savedPiChamber;
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('language best-practice rules default ON for all 10 packs (including Docker/CI, SQL, C/C++, Bash), inject only for matching diff files, and persist checkbox opt-outs', async () => {
  // Pure detection + prompt injection checks.
  assert.deepEqual(DEFAULT_LANGUAGE_RULES, {
    csharp: true,
    rust: true,
    typescript: true,
    powershell: true,
    python: true,
    go: true,
    docker: true,
    sql: true,
    cpp: true,
    bash: true,
  });
  assert.equal(
    formatEnabledLanguageSummary(DEFAULT_LANGUAGE_RULES, { short: true }),
    'C#, Rust, TS/JS, PowerShell, Python, Go, Docker/CI, SQL, C/C++, Bash',
  );

  const infraMatch = detectMatchingLanguagePacks({
    files: ['.github/workflows/release.yml', 'Dockerfile.prod', 'db/001_init.sql', 'src/core.cpp', 'scripts/setup.sh'],
  });
  assert.deepEqual(infraMatch.map((p) => p.id), ['docker', 'sql', 'cpp', 'bash']);

  const csRs = detectMatchingLanguagePacks({ files: ['src/Worker.cs', 'crates/core/src/lib.rs', 'README.md'] });
  assert.deepEqual(csRs.map((p) => p.id), ['csharp', 'rust']);

  const pyGo = detectMatchingLanguagePacks({ files: ['api/server.py', 'cmd/daemon/main.go'] });
  assert.deepEqual(pyGo.map((p) => p.id), ['python', 'go']);

  const psOnly = detectMatchingLanguagePacks({ files: ['scripts/Deploy.ps1'], languageRules: { powershell: true } });
  assert.deepEqual(psOnly.map((p) => p.id), ['powershell']);

  // Disabled language produces zero guidance even when files match.
  const disabledPs = detectMatchingLanguagePacks({
    files: ['scripts/Deploy.ps1'],
    languageRules: { ...DEFAULT_LANGUAGE_RULES, powershell: false },
  });
  assert.deepEqual(disabledPs, []);

  // Unrelated files (e.g. docs/config) add ZERO extra language lines to the review prompt.
  const mdPrompt = buildReviewPrompt({ diffText: '+hello docs', includedFiles: ['README.md', 'config.yaml'] });
  assert.doesNotMatch(mdPrompt, /Language-specific best-practice checks/);

  // Matching C# + PowerShell diff injects ONLY C# and PowerShell checklists.
  const mixedPrompt = buildReviewPrompt({
    diffText: 'diff --git a/App.cs b/App.cs\n+async void Run() {}',
    includedFiles: ['App.cs', 'Deploy.ps1'],
  });
  assert.match(mixedPrompt, /\[C# \/ \.NET\]/);
  assert.match(mixedPrompt, /\[PowerShell\]/);
  assert.doesNotMatch(mixedPrompt, /\[Rust\]/);
  assert.doesNotMatch(mixedPrompt, /\[Docker \/ CI \/ IaC\]/);

  // TypeScript/JS pack includes the pre-aborted AbortSignal listener race rule.
  const tsPrompt = buildReviewPrompt({
    diffText: 'diff --git a/worker.ts b/worker.ts\n+signal.addEventListener("abort", onAbort);',
    includedFiles: ['worker.ts'],
  });
  assert.match(tsPrompt, /\[TypeScript \/ JS\]/);
  assert.match(tsPrompt, /signal\.addEventListener\("abort"/);
  assert.match(tsPrompt, /if \(signal\?\.aborted\)/);

  // Inline CLI rule parsing supports aliases for all 10 packs and rejects invalid values.
  const parsedCli = parseLanguageRuleArgs('c#=off ps1=off py=off iac=off c++=off sh=off sqlite=off', DEFAULT_LANGUAGE_RULES);
  assert.equal(parsedCli.error, undefined);
  assert.deepEqual(parsedCli.updated, {
    csharp: false,
    rust: true,
    typescript: true,
    powershell: false,
    python: false,
    go: true,
    docker: false,
    sql: false,
    cpp: false,
    bash: false,
  });
  assert.ok(parseLanguageRuleArgs('unknown=off', DEFAULT_LANGUAGE_RULES).error);

  // Full extension flow: Review rules form, persistence across restart without freezing auto-picked model, and prompt gating.
  const savedPiChamber = globalThis.pichamber;
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-lr-rules-'));
  const cfgPath = path.join(tmpDir, 'cfg.json');
  const controls: PiChamberControlConfig[] = [];
  const panels: PiChamberPanelPatch[] = [];
  let rulesFormFields: PiChamberFormField[] | null = null;

  globalThis.pichamber = {
    apiVersion: 1,
    control: async (_ctx, ctrl) => { controls.push(ctrl); },
    panel: async (_ctx, panel) => { panels.push(panel); },
    form: async (_ctx, title, fields) => {
      assert.match(title, /Language Rules/);
      rulesFormFields = fields;
      return {
        csharp: 'false',
        rust: 'true',
        typescript: 'true',
        powershell: 'false',
        python: 'true',
        go: 'true',
        docker: 'true',
        sql: 'true',
        cpp: 'true',
        bash: 'true',
      };
    },
  };

  try {
    const promptsSeen: string[] = [];
    const fakePi = createFakePi();
    const ctx: PiContext = {
      cwd: tmpDir,
      model: { provider: 'provider-a', id: 'coder' },
      modelRegistry: {
        getAvailable: () => [
          { provider: 'provider-a', id: 'coder' },
          { provider: 'provider-b', id: 'reviewer' },
        ],
      },
      sessionManager: { getSessionId: () => 'sess-rules', getSessionFile: () => 'sess-rules.jsonl' },
      isIdle: () => true,
      ui: { notify: () => {}, setStatus: () => {} },
    };

    const ext = createLiveReviewerExtension({
      configPath: cfgPath,
      collectDiff: async () => ({
        diffText: 'diff --git a/Program.cs b/Program.cs\n+var x = 1;\ndiff --git a/src/lib.rs b/src/lib.rs\n+pub fn f() {}',
        diffHash: 'rules-dh-1',
        includedFiles: ['Program.cs', 'src/lib.rs'],
        skippedFiles: [],
        truncated: false,
        byteLength: 80,
        totalRawBytes: 80,
        isGitRepo: true,
        branch: 'main',
      }),
      runReviewer: async ({ prompt }) => {
        promptsSeen.push(prompt);
        return {
          text: JSON.stringify({ summary: 'Clean.', findings: [] }),
          durationMs: 40,
          ttftMs: 15,
          inputTokens: 30,
          outputTokens: 10,
          totalTokens: 40,
          tokPerSec: 100,
        };
      },
    });

    ext(fakePi);
    await fakePi.emit('session_start', {}, ctx);
    assert.ok(controls[0].items?.some((i) => i.id === 'rules' && i.command === 'live-review-rules'));

    // Open Review rules dialog via /live-review-rules -> all 10 checkboxes default to 'true' (<= 12 form limit).
    await runCmd(fakePi, 'live-review-rules', '', ctx);
    assert.ok(rulesFormFields);
    const seenRulesFields: PiChamberFormField[] = rulesFormFields;
    assert.equal(seenRulesFields.length, LANGUAGE_RULE_PACKS.length);
    assert.ok(seenRulesFields.length <= 12);
    for (const f of seenRulesFields) {
      assert.equal(f.type, 'checkbox');
      assert.equal(f.initial, 'true');
      assert.equal('defaultValue' in f, false);
    }

    // Persisted config saved unchecked C#/PowerShell WITHOUT freezing the auto-picked reviewerModel!
    const savedOnDisk = JSON.parse(await fs.readFile(cfgPath, 'utf8')) as {
      reviewerModel: string;
      languageRules: Record<string, boolean>;
    };
    assert.equal(savedOnDisk.reviewerModel, '');
    assert.deepEqual(savedOnDisk.languageRules, {
      csharp: false,
      rust: true,
      typescript: true,
      powershell: false,
      python: true,
      go: true,
      docker: true,
      sql: true,
      cpp: true,
      bash: true,
    });

    // Review runs against C# + Rust diff -> prompt contains ONLY Rust (C# was unchecked!).
    await runCmd(fakePi, 'live-review-now', '', ctx);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(promptsSeen.length, 1);
    assert.match(promptsSeen[0], /\[Rust\]/);
    assert.doesNotMatch(promptsSeen[0], /\[C# \/ \.NET\]/);
    assert.doesNotMatch(promptsSeen[0], /Project-specific review rules/);
    assert.equal(getPanelData(panels[panels.length - 1]).hasProjectRules, false);
    assert.deepEqual(getPanelData(panels[panels.length - 1]).lastMatchedLanguages, ['Rust']);
    assert.equal(getPanelData(panels[panels.length - 1]).rulesSummary, 'Rust, TS/JS, Python, Go, Docker/CI, SQL, C/C++, Bash');

    // Optional repo-local .pi/live-reviewer-rules.md is auto-loaded and capped cleanly when present!
    await fs.mkdir(path.join(tmpDir, '.pi'), { recursive: true });
    await fs.writeFile(
      path.join(tmpDir, '.pi', 'live-reviewer-rules.md'),
      '- Never introduce third-party CDNs or cloud AI endpoints.\n',
      'utf8',
    );
    await runCmd(fakePi, 'live-review-now', '', ctx);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(promptsSeen.length, 2);
    assert.match(promptsSeen[1], /Project-specific review rules \(\.pi\/live-reviewer-rules\.md\)/);
    assert.match(promptsSeen[1], /Never introduce third-party CDNs/);
    assert.equal(getPanelData(panels[panels.length - 1]).hasProjectRules, true);

    // Restarting a fresh session restores the saved opt-outs while keeping dynamic auto-pick!
    const fakePi2 = createFakePi();
    createLiveReviewerExtension({ configPath: cfgPath })(fakePi2);
    await fakePi2.emit('session_start', {}, ctx);
    assert.equal(getPanelData(panels[panels.length - 1]).rulesSummary, 'Rust, TS/JS, Python, Go, Docker/CI, SQL, C/C++, Bash');
    assert.equal(getPanelData(panels[panels.length - 1]).reviewerModel, 'provider-b/reviewer');
  } finally {
    globalThis.pichamber = savedPiChamber;
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('collectWorkspaceDiff includes files inside brand-new untracked subdirectories while honoring .gitignore', async () => {
  const execFileAsync = promisify(execFile);
  const git = (cwd: string, args: string[]) => execFileAsync('git', args, { cwd, windowsHide: true, encoding: 'utf8' });
  const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-lr-git-'));

  try {
    await git(repoDir, ['init', '-b', 'main']);
    await git(repoDir, ['config', 'user.name', 'Test User']);
    await git(repoDir, ['config', 'user.email', 'test@example.invalid']);
    await git(repoDir, ['config', 'commit.gpgsign', 'false']);
    await git(repoDir, ['config', 'core.autocrlf', 'false']);
    await fs.writeFile(path.join(repoDir, '.gitignore'), 'ignored-dir/\n*.secret\n', 'utf8');
    await fs.writeFile(path.join(repoDir, 'README.md'), '# demo\n', 'utf8');
    await git(repoDir, ['add', '.gitignore', 'README.md']);
    await git(repoDir, ['commit', '-m', 'init']);

    // Create brand-new nested untracked subdirectories (previously collapsed to `?? new-feature/` without -uall).
    await fs.mkdir(path.join(repoDir, 'new-feature', 'nested'), { recursive: true });
    await fs.writeFile(path.join(repoDir, 'new-feature', 'storage.mjs'), 'export const run = (x) => eval(x);\n', 'utf8');
    await fs.writeFile(path.join(repoDir, 'new-feature', 'nested', 'helper.mjs'), 'export const ok = true;\n', 'utf8');

    // Create ignored files that MUST stay excluded.
    await fs.mkdir(path.join(repoDir, 'ignored-dir'), { recursive: true });
    await fs.writeFile(path.join(repoDir, 'ignored-dir', 'skip.mjs'), 'export const secret = 1;\n', 'utf8');
    await fs.writeFile(path.join(repoDir, 'new-feature', 'creds.secret'), 'TOKEN=nope\n', 'utf8');

    const diff = await collectWorkspaceDiff({
      cwd: repoDir,
      touchedFiles: [
        'new-feature/storage.mjs',
        'ignored-dir/skip.mjs',
        'README.md',
      ],
    });

    assert.equal(diff.isGitRepo, true);
    assert.ok(diff.diffHash.length === 16);
    assert.equal(diff.includedFiles[0], 'new-feature/storage.mjs');
    assert.ok(diff.includedFiles.includes('new-feature/nested/helper.mjs'));
    assert.equal(diff.includedFiles.includes('ignored-dir/skip.mjs'), false);
    assert.equal(diff.includedFiles.includes('new-feature/creds.secret'), false);
    assert.equal(diff.includedFiles.includes('README.md'), false);
    assert.match(diff.diffText, /eval\(x\)/);
    assert.doesNotMatch(diff.diffText, /TOKEN=nope/);
  } finally {
    await fs.rm(repoDir, { recursive: true, force: true });
  }
});

test('formatCliStatus shows ready before any review completes and reserves clean for reviewCount > 0', () => {
  assert.equal(
    formatCliStatus({ enabled: false, status: 'idle', reviewerModel: 'provider-b/rev', reviewCount: 0, findings: [] }),
    'Live Review: off',
  );
  assert.equal(
    formatCliStatus({ enabled: true, status: 'idle', reviewerModel: 'provider-b/rev', reviewCount: 0, findings: [] }),
    'Live Review: ready (provider-b/rev)',
  );
  assert.equal(
    formatCliStatus({ enabled: true, status: 'idle', reviewerModel: 'provider-b/rev', reviewCount: 1, findings: [] }),
    'Live Review: clean (provider-b/rev)',
  );
  assert.equal(
    formatCliStatus({
      enabled: true,
      status: 'idle',
      reviewerModel: 'provider-b/rev',
      reviewCount: 1,
      findings: [{ severity: 'critical', dismissed: false }],
    }),
    'Live Review: 1 crit',
  );
});

test('isSensitiveDiffPath and capDiffForReview exclude secrets/keys across root and nested paths while keeping safe templates', async () => {
  const sensitiveCases = [
    '.env',
    '.env.local',
    'apps/web/.env.production',
    'certs/server.pem',
    'deploy/tls/private.key',
    'certs/client.p12',
    'certs/client.pfx',
    'java/truststore.jks',
    'keys/id_rsa',
    'infra/ssh/id_ed25519',
    'infra/ssh/id_ed25519_deploy',
    'config/credentials.json',
    '.npmrc',
    'deploy/.netrc',
    'config/secrets.yaml',
    'secrets.json',
  ];
  for (const p of sensitiveCases) {
    assert.equal(isSensitiveDiffPath(p), true, `expected ${p} to be flagged sensitive`);
  }

  const safeCases = [
    'src/auth.js',
    '.env.example',
    'apps/web/.env.sample',
    'apps/web/.env.template',
    'keys/id_ed25519.pub',
    'config/secrets.yaml.example',
    'src/keyboard.ts',
  ];
  for (const p of safeCases) {
    assert.equal(isSensitiveDiffPath(p), false, `expected ${p} NOT to be flagged sensitive`);
  }

  const capped = capDiffForReview({
    unifiedDiff: [
      'diff --git a/.env.local b/.env.local',
      '@@ -0,0 +1 @@',
      '+OPENAI_API_KEY=sk-live-secret-never-leak',
      'diff --git a/deploy/certs/server.pem b/deploy/certs/server.pem',
      '@@ -0,0 +1 @@',
      '+-----BEGIN PRIVATE KEY-----',
      'diff --git "a/my dir/.env" "b/my dir/.env"',
      '@@ -0,0 +1 @@',
      '+QUOTED_PATH_SECRET=never-leak-quoted',
      'diff --git a/.env b/renamed-public.txt',
      '@@ -1 +1 @@',
      '-OLD_ENV_SECRET=never-leak-rename',
      '+renamed',
      'diff --git a/src/app.js b/src/app.js',
      '@@ -1 +1 @@',
      '+export const ok = true;',
    ].join('\n'),
  });
  assert.deepEqual(capped.includedFiles, ['src/app.js']);
  assert.ok(capped.skippedFiles.includes('.env.local (skipped sensitive file)'));
  assert.ok(capped.skippedFiles.includes('deploy/certs/server.pem (skipped sensitive file)'));
  assert.ok(capped.skippedFiles.includes('my dir/.env (skipped sensitive file)'));
  assert.ok(capped.skippedFiles.includes('renamed-public.txt (skipped sensitive file)'));
  assert.doesNotMatch(capped.diffText, /sk-live-secret-never-leak/);
  assert.doesNotMatch(capped.diffText, /BEGIN PRIVATE KEY/);
  assert.doesNotMatch(capped.diffText, /never-leak-quoted/);
  assert.doesNotMatch(capped.diffText, /never-leak-rename/);
  assert.match(capped.diffText, /# Omitted\/Skipped Files/);
  assert.match(capped.diffText, /- \.env\.local \(skipped sensitive file\)/);

  // Real-git collectWorkspaceDiff never reads or leaks untracked sensitive files.
  const execFileAsync = promisify(execFile);
  const git = (cwd: string, args: string[]) => execFileAsync('git', args, { cwd, windowsHide: true, encoding: 'utf8' });
  const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-lr-sens-'));
  try {
    await git(repoDir, ['init', '-b', 'main']);
    await git(repoDir, ['config', 'user.name', 'Test User']);
    await git(repoDir, ['config', 'user.email', 'test@example.invalid']);
    await git(repoDir, ['config', 'commit.gpgsign', 'false']);
    await git(repoDir, ['config', 'core.autocrlf', 'false']);
    await fs.writeFile(path.join(repoDir, 'index.js'), 'export const a = 1;\n', 'utf8');
    await git(repoDir, ['add', 'index.js']);
    await git(repoDir, ['commit', '-m', 'init']);

    await fs.mkdir(path.join(repoDir, 'nested', 'ssh'), { recursive: true });
    await fs.writeFile(path.join(repoDir, '.env'), 'DB_PASS=super-secret-env\n', 'utf8');
    await fs.writeFile(path.join(repoDir, 'nested', 'ssh', 'id_ed25519'), 'PRIVATE_SSH_KEY_MATERIAL\n', 'utf8');
    await fs.writeFile(path.join(repoDir, 'nested', 'tls.key'), 'PRIVATE_TLS_KEY_MATERIAL\n', 'utf8');
    await fs.writeFile(path.join(repoDir, 'index.js'), 'export const a = 2;\n', 'utf8');

    const diff = await collectWorkspaceDiff({ cwd: repoDir, touchedFiles: ['.env', 'index.js'] });
    assert.deepEqual(diff.includedFiles, ['index.js']);
    assert.ok(diff.skippedFiles.includes('.env (skipped sensitive file)'));
    assert.ok(diff.skippedFiles.includes('nested/ssh/id_ed25519 (skipped sensitive file)'));
    assert.ok(diff.skippedFiles.includes('nested/tls.key (skipped sensitive file)'));
    assert.doesNotMatch(diff.diffText, /super-secret-env/);
    assert.doesNotMatch(diff.diffText, /PRIVATE_SSH_KEY_MATERIAL/);
    assert.doesNotMatch(diff.diffText, /PRIVATE_TLS_KEY_MATERIAL/);
  } finally {
    await fs.rm(repoDir, { recursive: true, force: true });
  }
});

test('applyPiJsonEvent accumulates multi-turn usage for read_only_tools and preserves autoSent badge across reviews', async () => {
  const st = { text: '', error: '', ttftMs: null, inputTokens: 0, outputTokens: 0, totalTokens: 0 };
  applyPiJsonEvent(st, JSON.stringify({
    type: 'message_end',
    message: { role: 'assistant', content: [], usage: { input: 200, output: 15, totalTokens: 215 } },
  }), 100);
  applyPiJsonEvent(st, JSON.stringify({
    type: 'message_end',
    message: { role: 'assistant', content: [{ type: 'text', text: '{"summary":"ok","findings":[]}' }], usage: { input: 350, output: 45, totalTokens: 395 } },
  }), 400);
  assert.equal(st.inputTokens, 550);
  assert.equal(st.outputTokens, 60);
  assert.equal(st.totalTokens, 610);

  // Built-in llama.cpp extension arg & child recursion guard env.
  assert.deepEqual(getModelExtensionArgs('llama.cpp/qwen3-coder'), ['-e', 'builtin:llama.cpp']);
  assert.deepEqual(getModelExtensionArgs('LLAMA.CPP/devstral'), ['-e', 'builtin:llama.cpp']);
  assert.deepEqual(getModelExtensionArgs('gpu-b/reviewer'), []);

  // Verify autoSent badge stays true when the same Critical finding persists in a subsequent review.
  const savedPiChamber = globalThis.pichamber;
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-lr-autosent-'));
  const cfgPath = path.join(tmpDir, 'cfg.json');
  const panels: PiChamberPanelPatch[] = [];
  globalThis.pichamber = {
    apiVersion: 1,
    control: async () => {},
    panel: async (_ctx, panel) => { panels.push(panel); },
    card: async () => {},
  };

  try {
    const fakePi = createFakePi();
    const ctx: PiContext = {
      cwd: tmpDir,
      model: { provider: 'provider-a', id: 'coder' },
      modelRegistry: {
        getAvailable: () => [
          { provider: 'provider-a', id: 'coder' },
          { provider: 'provider-b', id: 'reviewer' },
        ],
      },
      isIdle: () => true,
      ui: { notify: () => {}, setStatus: () => {} },
    };

    let rev = 0;
    let reviewerCalls = 0;
    const ext = createLiveReviewerExtension({
      configPath: cfgPath,
      autoSteerCooldownMs: 0,
      collectDiff: async () => {
        rev += 1;
        if (rev === 3) {
          // Only sensitive files changed -> must NOT invoke reviewer model!
          return {
            diffText: '# Omitted/Skipped Files\n- .env (skipped sensitive file)',
            diffHash: 'sens-only',
            includedFiles: [],
            skippedFiles: ['.env (skipped sensitive file)'],
            truncated: false,
            byteLength: 58,
            totalRawBytes: 0,
            isGitRepo: true,
            branch: 'main',
          };
        }
        return {
          diffText: `diff --git a/app.js b/app.js\n+eval(x_${rev});`,
          diffHash: `dh-${rev}`,
          includedFiles: ['app.js'],
          skippedFiles: [],
          truncated: false,
          byteLength: 40,
          totalRawBytes: 40,
          isGitRepo: true,
          branch: 'main',
        };
      },
      runReviewer: async () => {
        reviewerCalls += 1;
        return {
          text: JSON.stringify({
            summary: 'Persistent critical',
            findings: [
              { severity: 'critical', file: 'app.js', line: 1, title: 'Dangerous eval', detail: 'Remote code execution', fix: 'Remove eval' },
            ],
          }),
          durationMs: 50,
          ttftMs: 10,
          inputTokens: 10,
          outputTokens: 10,
          totalTokens: 20,
          tokPerSec: 100,
        };
      },
    });

    ext(fakePi);
    await fakePi.emit('session_start', {}, ctx);

    // Review 1: auto-sends Critical finding.
    await runCmd(fakePi, 'live-review-now', '', ctx);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(fakePi.sentMessages.length, 1);
    assert.equal(getPanelData(panels[panels.length - 1]).findings[0].sent, true);
    assert.equal(getPanelData(panels[panels.length - 1]).findings[0].autoSent, true);

    // Review 2 (new diff, same persistent finding): must preserve autoSent: true!
    await runCmd(fakePi, 'live-review-now', '', ctx);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(fakePi.sentMessages.length, 1);
    assert.equal(getPanelData(panels[panels.length - 1]).findings[0].sent, true);
    assert.equal(getPanelData(panels[panels.length - 1]).findings[0].autoSent, true);

    // Review 3 (only sensitive files changed): must NOT invoke reviewer model!
    assert.equal(reviewerCalls, 2);
    await runCmd(fakePi, 'live-review-now', '', ctx);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(reviewerCalls, 2);
  } finally {
    globalThis.pichamber = savedPiChamber;
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('supports staged & Pre-PR branch scopes, diff hunk extraction, model dropdown + thinking, delta/resolved tracking, draft/suppress, tool telemetry, message renderer, and usage reporting', async () => {
  // 1. Real git staged & branch scopes + hunk extraction.
  const execFileAsync = promisify(execFile);
  const git = (cwd: string, args: string[]) => execFileAsync('git', args, { cwd, windowsHide: true, encoding: 'utf8' });
  const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-lr-scopes-'));
  try {
    await git(repoDir, ['init', '-b', 'main']);
    await git(repoDir, ['config', 'user.name', 'Test User']);
    await git(repoDir, ['config', 'user.email', 'test@example.invalid']);
    await git(repoDir, ['config', 'commit.gpgsign', 'false']);
    await git(repoDir, ['config', 'core.autocrlf', 'false']);
    await fs.writeFile(path.join(repoDir, 'app.js'), 'const a = 1;\nconst b = 2;\nconst c = 3;\n', 'utf8');
    await git(repoDir, ['add', 'app.js']);
    await git(repoDir, ['commit', '-m', 'base']);

    await git(repoDir, ['checkout', '-b', 'feat/pre-pr']);
    await fs.writeFile(path.join(repoDir, 'app.js'), 'const a = 1;\nconst b = eval(input);\nconst c = 3;\n', 'utf8');
    await git(repoDir, ['add', 'app.js']);
    await git(repoDir, ['commit', '-m', 'branch change']);

    // Add staged and unstaged changes separately.
    await fs.writeFile(path.join(repoDir, 'staged.js'), 'export const s = 1;\n', 'utf8');
    await git(repoDir, ['add', 'staged.js']);
    await fs.writeFile(path.join(repoDir, 'unstaged.js'), 'export const u = 1;\n', 'utf8');

    const stagedDiff = await collectWorkspaceDiff({ cwd: repoDir, scope: 'staged' });
    assert.deepEqual(stagedDiff.includedFiles, ['staged.js']);
    assert.equal(stagedDiff.scope, 'staged');

    const branchDiff = await collectWorkspaceDiff({ cwd: repoDir, scope: 'branch' });
    assert.equal(branchDiff.scope, 'branch');
    assert.equal(branchDiff.baseRef, 'main');
    assert.deepEqual(branchDiff.includedFiles, ['app.js']);
    const hunk = extractDiffHunk(branchDiff.diffText, 'app.js', 2);
    assert.match(hunk, /@@ /);
    assert.match(hunk, /\+const b = eval\(input\);/);

    const branchPrompt = buildReviewPrompt({ diffText: branchDiff.diffText, scope: 'branch', baseRef: 'main' });
    assert.match(branchPrompt, /Pre-PR/i);
  } finally {
    await fs.rm(repoDir, { recursive: true, force: true });
  }

  // 2. Model dropdown prioritization + thinking args + tool telemetry + message renderer + usage reporting.
  assert.deepEqual(getThinkingArgs('high'), ['--thinking', 'high']);
  assert.deepEqual(getThinkingArgs('default'), []);
  const selectInfo = buildModelSelectOptions({
    model: { provider: 'gpu-a', id: 'coder' },
    modelRegistry: {
      getAvailable: () => [
        { provider: 'gpu-a', id: 'coder' },
        { provider: 'gpu-b', id: 'rev' },
      ],
    },
  }, 'gpu-b/rev');
  assert.equal(selectInfo.options[0], 'gpu-b/rev (separate provider)');
  assert.equal(stripModelOptionLabel(selectInfo.options[0]), 'gpu-b/rev');

  const toolState: {
    text: string;
    error: string;
    ttftMs: number | null;
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
    toolCallCount: number;
    currentTool: string;
    steps: ToolExecutionStep[];
  } = { text: '', error: '', ttftMs: null, inputTokens: 0, outputTokens: 0, totalTokens: 0, toolCallCount: 0, currentTool: '', steps: [] };
  applyPiJsonEvent(toolState, JSON.stringify({ type: 'tool_execution_start', toolCallId: 'c1', toolName: 'read', args: { path: 'app.js' } }), 20);
  assert.equal(toolState.currentTool, 'read app.js');
  applyPiJsonEvent(toolState, JSON.stringify({ type: 'tool_execution_end', toolCallId: 'c1', toolName: 'read', isError: false, durationMs: 12 }), 32);
  assert.equal(toolState.steps[0].state, 'done');
  assert.equal(toolState.currentTool, '');

  const renderer = createLiveReviewerMessageRenderer();
  const comp = renderer({
    content: '[Live Reviewer]\n- [CRITICAL] app.js:2 — eval injection',
    details: { autoSent: true, reviewerModel: 'gpu-b/rev', findingIds: ['f1'] },
  }, { expanded: true });
  const renderedLines = comp.render(80);
  assert.match(renderedLines[0], /Auto-flagged Critical/);
  assert.ok(renderedLines.some((l) => l.includes('eval injection')));

  // 3. Extension flow: delta/resolved, /live-review-draft, /live-review-suppress, message renderer registration, usage append.
  const savedPiChamber = globalThis.pichamber;
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-lr-v11-'));
  const cfgPath = path.join(tmpDir, 'cfg.json');
  const panels: PiChamberPanelPatch[] = [];
  const usages: Array<{ kind: string; provider: string; model: string; usage: PiUsage; note?: string }> = [];
  const renderers = new Map<string, PiMessageRenderer>();
  let editorText = '';
  const emittedEvents: Array<{ ch: string; data: unknown }> = [];
  globalThis.pichamber = {
    apiVersion: 1,
    control: async () => {},
    panel: async (_ctx, p) => { panels.push(p); },
    card: async () => {},
  };

  try {
    const fakePi = createFakePi();
    fakePi.registerMessageRenderer = (type, fn) => { renderers.set(type, fn); };
    fakePi.appendUsage = (entry) => { usages.push(entry); };
    fakePi.events = {
      emit: ((ch: string, data: unknown) => { emittedEvents.push({ ch, data }); }) as NonNullable<PiEventsBus['emit']>,
      on: (() => {}) as NonNullable<PiEventsBus['on']>,
    };

    const ctx: PiContext = {
      cwd: tmpDir,
      model: { provider: 'gpu-a', id: 'coder' },
      modelRegistry: {
        getAvailable: () => [
          { provider: 'gpu-a', id: 'coder' },
          { provider: 'gpu-b', id: 'rev' },
        ],
      },
      isIdle: () => true,
      ui: {
        notify: () => {},
        setStatus: () => {},
        setEditorText: (t) => { editorText = t; },
        confirm: async () => true,
      },
    };

    let runNo = 0;
    const ext = createLiveReviewerExtension({
      configPath: cfgPath,
      collectDiff: async ({ scope } = {}) => ({
        diffText: `diff --git a/app.js b/app.js\n@@ -1,2 +1,2 @@\n const a = 1;\n+const b = eval(x_${++runNo});`,
        diffHash: `h-${runNo}`,
        includedFiles: ['app.js'],
        skippedFiles: [],
        truncated: false,
        byteLength: 80,
        totalRawBytes: 80,
        isGitRepo: true,
        branch: 'feat/test',
        baseRef: scope === 'branch' ? 'main' : '',
        scope: scope === 'staged' || scope === 'branch' ? scope : 'working',
        gitRoot: tmpDir,
      }),
      runReviewer: async () => ({
        text: JSON.stringify(runNo === 1
          ? {
            summary: 'Two warnings',
            findings: [
              { severity: 'warning', file: 'app.js', line: 2, title: 'Issue A', detail: 'D1', fix: 'F1' },
              { severity: 'warning', file: 'app.js', line: 2, title: 'Issue B', detail: 'D2', fix: 'F2' },
            ],
          }
          : {
            summary: 'One persisting',
            findings: [
              { severity: 'warning', file: 'app.js', line: 2, title: 'Issue A', detail: 'D1', fix: 'F1' },
            ],
          }),
        durationMs: 50,
        ttftMs: 10,
        inputTokens: 100,
        outputTokens: 25,
        totalTokens: 125,
        tokPerSec: 100,
      }),
    });

    ext(fakePi);
    assert.equal(renderers.has('pi-live-reviewer'), true);
    await fakePi.emit('session_start', {}, ctx);
    assert.ok(emittedEvents.some((e) => e.ch === 'pi-live-reviewer:model' && (e.data as PiLiveReviewerModelEvent).reviewerModel === 'gpu-b/rev'));

    // Run 1 (Pre-PR branch): finds Issue A & B, reports usage, attaches hunk.
    await runCmd(fakePi, 'live-review-branch', '', ctx);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(usages.length, 1);
    assert.equal(usages[0].kind, 'live-reviewer');
    assert.equal(usages[0].usage.totalTokens, 125);
    const r1Data = getPanelData(panels[panels.length - 1]);
    assert.equal(r1Data.scope, 'branch');
    assert.equal(r1Data.findings[0].delta, 'new');
    assert.match(r1Data.findings[0].hunk, /eval\(x_1\)/);

    // Run 2: Issue A is persisting (`Still open`), Issue B is in `resolvedSinceLastReview`!
    await runCmd(fakePi, 'live-review-now', '', ctx);
    await new Promise((r) => setTimeout(r, 30));
    const r2Data = getPanelData(panels[panels.length - 1]);
    assert.equal(r2Data.findings[0].delta, 'persisting');
    assert.equal(r2Data.resolvedSinceLastReview.length, 1);
    assert.equal(r2Data.resolvedSinceLastReview[0].title, 'Issue B');

    // Draft into composer via /live-review-draft.
    const findingId = r2Data.findings[0].id;
    await runCmd(fakePi, 'live-review-draft', findingId, ctx);
    assert.match(editorText, /Issue A/);

    // Suppress in .pi/live-reviewer-rules.md via /live-review-suppress.
    await runCmd(fakePi, 'live-review-suppress', findingId, ctx);
    const rulesFile = await fs.readFile(path.join(tmpDir, '.pi', 'live-reviewer-rules.md'), 'utf8');
    assert.match(rulesFile, /- Ignore: Issue A in `app\.js`/);

    // Verify reportChildUsage fallback on ctx.sessionManager.appendUsage too.
    const smUsages: unknown[][] = [];
    assert.equal(reportChildUsage({} as unknown as PiExtensionAPI, { sessionManager: { appendUsage: (...args) => { smUsages.push(args); } } }, {
      kind: 'test-kind',
      modelSpec: 'prov/mod',
      inputTokens: 10,
      outputTokens: 5,
    }), true);
    assert.equal(smUsages.length, 1);
    assert.equal(smUsages[0][0], 'test-kind');
    assert.equal(smUsages[0][1], 'prov');
    assert.equal(smUsages[0][2], 'mod');
  } finally {
    globalThis.pichamber = savedPiChamber;
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('model-rotation resilience: cross-family auto-pick, rotated fallback, critical_and_warning, local ledger, and end-to-end promote to rule', async () => {
  const savedPiChamber = globalThis.pichamber;
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-lr-rot-'));
  const cfgPath = path.join(tmpDir, 'cfg.json');
  const ledgerPath = path.join(tmpDir, 'metrics', 'reviewer-findings.jsonl');
  const panels: PiChamberPanelPatch[] = [];
  const cards: PiChamberCardConfig[] = [];
  const formsSeen: Array<{ title: string; fields: PiChamberFormField[] }> = [];

  globalThis.pichamber = {
    apiVersion: 1,
    control: async () => {},
    panel: async (_ctx, p) => { panels.push(p); },
    card: async (_ctx, c) => { cards.push(c); },
    form: async (_ctx, title, fields) => {
      formsSeen.push({ title, fields });
      if (title === 'Live Reviewer Settings') {
        const out: Record<string, string | boolean | undefined> = {};
        for (const f of fields) out[f.id] = f.initial;
        return out;
      }
      return null;
    },
  };

  try {
    const { extractModelFamily } = await import('./index.ts');
    const { default: decisionCaptureExtension } = await import('../pi-decision-capture/index.ts');
    assert.equal(extractModelFamily('gpu-c/llama-3.3-70b'), 'llama');
    assert.equal(extractModelFamily('gpu-b/swift-qwen-coder-32b'), 'qwen');

    const multiCtx: PiContext = {
      cwd: tmpDir,
      model: { provider: 'gpu-a', id: 'qwen-coder-32b' },
      modelRegistry: {
        getAvailable: () => [
          { provider: 'gpu-a', id: 'qwen-coder-32b' },
          { provider: 'gpu-b', id: 'qwen-coder-14b' },
          { provider: 'gpu-c', id: 'llama-3.3-70b' },
        ],
      },
      sessionManager: { getSessionId: () => 'sess-rot', getSessionFile: () => 'sess-rot.jsonl' },
      isIdle: () => true,
      ui: { notify: () => {}, setStatus: () => {} },
    };
    assert.equal(suggestReviewerModel(multiCtx, { requireDifferentProvider: true }), 'gpu-c/llama-3.3-70b');

    await fs.writeFile(cfgPath, JSON.stringify({
      reviewerModel: 'old-gpu/retired-model',
      autoSend: 'critical_and_warning',
      defaultEnabled: true,
    }), 'utf8');

    const eventBus = new Map<string, Array<(data: unknown) => void>>();
    const sharedEvents: PiEventsBus = {
      on: ((ch: string, fn: (data: unknown) => void) => {
        const list = eventBus.get(ch) ?? [];
        list.push(fn);
        eventBus.set(ch, list);
      }) as NonNullable<PiEventsBus['on']>,
      emit: ((ch: string, data: unknown) => {
        for (const fn of eventBus.get(ch) || []) fn(data);
      }) as NonNullable<PiEventsBus['emit']>,
    };
    const fakePi = createFakePi();
    fakePi.events = sharedEvents;
    const capturePi = createFakePi();
    capturePi.events = sharedEvents;
    decisionCaptureExtension(capturePi);

    const ext = createLiveReviewerExtension({
      configPath: cfgPath,
      metricsPath: ledgerPath,
      autoSteerCooldownMs: 0,
      collectDiff: async () => ({
        diffText: 'diff --git a/server.mjs b/server.mjs\n+async function readBody(req) {}',
        diffHash: 'rot-dh-1',
        includedFiles: ['server.mjs'],
        skippedFiles: [],
        truncated: false,
        byteLength: 64,
        totalRawBytes: 64,
        isGitRepo: true,
        branch: 'main',
      }),
      runReviewer: async () => ({
        text: JSON.stringify({
          summary: 'Found unbounded body warning',
          findings: [
            { severity: 'warning', file: 'server.mjs', line: 1, title: 'Unbounded readBody DoS', detail: 'No 413 cap', fix: 'Enforce maxBodyBytes' },
          ],
        }),
        durationMs: 42,
        ttftMs: 12,
        inputTokens: 80,
        outputTokens: 20,
        totalTokens: 100,
        tokPerSec: 80,
      }),
    });

    ext(fakePi);
    await fakePi.emit('session_start', {}, multiCtx);
    const initPanel = getPanelData(panels[panels.length - 1]);
    assert.equal(initPanel.reviewerModel, 'gpu-c/llama-3.3-70b');
    assert.equal(initPanel.autoSend, 'critical_and_warning');

    // Opening Configure while auto-picked must keep 'Auto' selected and persist 'auto'.
    await runCmd(fakePi, 'live-review-config', '', multiCtx);
    const cfgForm = formsSeen.find((f) => f.title === 'Live Reviewer Settings');
    assert.ok(cfgForm);
    assert.equal(cfgForm.fields.find((f) => f.id === 'reviewerModel')?.initial, 'Auto (separate provider / family)');
    const savedAfterCfg = JSON.parse(await fs.readFile(cfgPath, 'utf8')) as { reviewerModel: string };
    assert.equal(savedAfterCfg.reviewerModel, 'auto');

    await runCmd(fakePi, 'live-review-now', '', multiCtx);
    await new Promise((r) => setTimeout(r, 40));

    assert.equal(fakePi.sentMessages.length, 1);
    assert.match(fakePi.sentMessages[0].msg.content, /Auto-flagged Warning finding\(s\)/);
    assert.match(fakePi.sentMessages[0].msg.content, /Unbounded readBody DoS/);

    const summary = await readReviewLedgerSummary(ledgerPath, { days: 30 });
    assert.equal(summary.reviewCount, 1);
    assert.equal(summary.warningFindings, 1);
    assert.equal(summary.coderBreakdown[0].model, 'gpu-a/qwen-coder-32b');
    assert.match(formatLedgerStatsMarkdown(summary), /Unbounded readBody DoS/);

    await runCmd(fakePi, 'live-review-stats', '14', multiCtx);
    assert.ok(cards.some((c) => c.id === 'live-reviewer-stats-14d'));

    // Promote to rule opens real pi-decision-capture form via { ctx, prefill, ack }.
    const fid = getPanelData(panels[panels.length - 1]).findings[0].id;
    await runCmd(fakePi, 'live-review-promote', fid, multiCtx);
    await new Promise((r) => setTimeout(r, 15));
    const captureForm = formsSeen.find((f) => f.title === 'Capture decision');
    assert.ok(captureForm, 'live-review-promote must open pi-decision-capture form');
    assert.equal(captureForm.fields.find((f) => f.id === 'format')?.initial, 'rule');
    assert.match(captureForm.fields.find((f) => f.id === 'title')?.initial ?? '', /Unbounded readBody DoS/);

    await appendReviewLedgerEntry(ledgerPath, buildLedgerRecord({
      coderModel: 'gpu-d/deepseek-coder-v2',
      reviewerModel: 'gpu-b/qwen-coder-14b',
      findings: [{ severity: 'warning', fingerprint: 'fp-x', file: 'server.mjs', title: 'Unbounded readBody DoS' }],
    }));
    const multiSummary = await readReviewLedgerSummary(ledgerPath, { days: 30 });
    assert.equal(multiSummary.topRecurring[0].distinctCoders, 2);
  } finally {
    globalThis.pichamber = savedPiChamber;
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('incremental follow-up diff narrows cleanly across skipped-file footers, focus reorders, branch switches, and /live-review clear', async () => {
  const savedPiChamber = globalThis.pichamber;
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-lr-inc-'));
  const cfgPath = path.join(tmpDir, 'cfg.json');
  const panels: PiChamberPanelPatch[] = [];
  const promptsSeen: string[] = [];

  globalThis.pichamber = {
    apiVersion: 1,
    control: async () => {},
    panel: async (_ctx, p) => { panels.push(p); },
  };

  try {
    await fs.writeFile(cfgPath, JSON.stringify({
      reviewerModel: 'gpu-b/rev',
      autoSend: 'off',
      defaultEnabled: true,
    }), 'utf8');

    const fileA = 'diff --git a/a.js b/a.js\n--- a/a.js\n+++ b/a.js\n@@ -1 +1 @@\n+const a = 1;';
    const fileB1 = 'diff --git a/b.js b/b.js\n--- a/b.js\n+++ b/b.js\n@@ -1 +1 @@\n+const b = eval(x);';
    const fileB2 = 'diff --git a/b.js b/b.js\n--- a/b.js\n+++ b/b.js\n@@ -1 +1 @@\n+const b = Number(x);';
    const skippedFooter = '# Omitted/Skipped Files\n- package-lock.json (skipped lock/minified/binary)';

    let round = 0;
    let currentBranch = 'main';
    const fakePi = createFakePi();
    const ext = createLiveReviewerExtension({
      configPath: cfgPath,
      metricsPath: '',
      collectDiff: async () => {
        round += 1;
        // Round 2 flips section order (b.js before a.js) while keeping # Omitted/Skipped Files at the end!
        const diffText = round === 1
          ? `${fileA}\n\n${fileB1}\n\n${skippedFooter}`
          : `${fileB2}\n\n${fileA}\n\n${skippedFooter}`;
        return {
          diffText,
          diffHash: `inc-dh-${round}`,
          includedFiles: ['a.js', 'b.js'],
          skippedFiles: ['package-lock.json (skipped lock/minified/binary)'],
          truncated: false,
          byteLength: diffText.length,
          totalRawBytes: diffText.length,
          isGitRepo: true,
          branch: currentBranch,
          gitRoot: tmpDir,
        };
      },
      runReviewer: async ({ prompt }) => {
        promptsSeen.push(prompt);
        if (promptsSeen.length === 1) {
          return {
            text: JSON.stringify({
              summary: 'Two findings',
              findings: [
                { severity: 'warning', file: 'a.js', line: 1, title: 'Unchanged file warning', detail: 'In a.js', fix: 'Fix a.js' },
                { severity: 'critical', file: 'b.js', line: 1, title: 'Eval bug in b.js', detail: 'In b.js', fix: 'Fix b.js' },
              ],
            }),
            durationMs: 30,
            ttftMs: 10,
            inputTokens: 100,
            outputTokens: 20,
            totalTokens: 120,
            tokPerSec: 80,
          };
        }
        return {
          text: JSON.stringify({ summary: 'b.js is now clean', findings: [] }),
          durationMs: 15,
          ttftMs: 5,
          inputTokens: 40,
          outputTokens: 10,
          totalTokens: 50,
          tokPerSec: 80,
        };
      },
    });

    const ctx: PiContext = {
      cwd: tmpDir,
      model: { provider: 'gpu-a', id: 'coder' },
      sessionManager: { getSessionId: () => 's-inc', getSessionFile: () => 's-inc.jsonl' },
      isIdle: () => true,
      ui: { notify: () => {}, setStatus: () => {} },
    };

    ext(fakePi);
    await fakePi.emit('session_start', {}, ctx);

    // Round 1 (turn_end): full diff with both a.js and b.js
    await fakePi.emit('tool_result', { toolName: 'edit', isError: false, input: { path: 'b.js' } }, ctx);
    await fakePi.emit('turn_end', {}, ctx);
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(promptsSeen.length, 1);
    assert.match(promptsSeen[0], /diff --git a\/a\.js b\/a\.js/);
    assert.match(promptsSeen[0], /diff --git a\/b\.js b\/b\.js/);

    // Round 2 (automatic turn_end): order flipped + skipped footer present -> a.js STILL omitted, finding PRESERVED, b.js RESOLVED!
    await fakePi.emit('tool_result', { toolName: 'edit', isError: false, input: { path: 'b.js' } }, ctx);
    await fakePi.emit('turn_end', {}, ctx);
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(promptsSeen.length, 2);
    assert.doesNotMatch(promptsSeen[1], /diff --git a\/a\.js b\/a\.js/, 'Unchanged a.js diff should be omitted even when footer moves across files');
    assert.match(promptsSeen[1], /diff --git a\/b\.js b\/b\.js/);
    assert.match(promptsSeen[1], /# Omitted\/Skipped Files/);
    assert.match(promptsSeen[1], /Incremental follow-up/);

    const r2Data = getPanelData(panels[panels.length - 1]);
    assert.equal(r2Data.findings.length, 1, 'Finding in unchanged a.js must be carried over');
    assert.equal(r2Data.findings[0].file, 'a.js');
    assert.equal(r2Data.findings[0].delta, 'persisting');
    assert.match(r2Data.summary, /1 persisting in unchanged file/);
    assert.equal(r2Data.resolvedSinceLastReview.length, 1);
    assert.equal(r2Data.resolvedSinceLastReview[0].file, 'b.js');

    // Round 3: switching branches disables incremental narrowing and sends full diff!
    currentBranch = 'feat/other';
    await fakePi.emit('tool_result', { toolName: 'edit', isError: false, input: { path: 'b.js' } }, ctx);
    await fakePi.emit('turn_end', {}, ctx);
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(promptsSeen.length, 3);
    assert.match(promptsSeen[2], /diff --git a\/a\.js b\/a\.js/, 'Branch change must send full diff');

    // Round 4: /live-review clear resets incremental baseline so cleared findings are never resurrected!
    await runCmd(fakePi, 'live-review', 'clear', ctx);
    await fakePi.emit('tool_result', { toolName: 'edit', isError: false, input: { path: 'b.js' } }, ctx);
    await fakePi.emit('turn_end', {}, ctx);
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(promptsSeen.length, 4);
    assert.match(promptsSeen[3], /diff --git a\/a\.js b\/a\.js/, 'Clear must reset incremental file-hash baseline');
    assert.equal(getPanelData(panels[panels.length - 1]).findings.length, 0);
  } finally {
    globalThis.pichamber = savedPiChamber;
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
