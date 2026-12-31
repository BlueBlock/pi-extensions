import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import test from 'node:test';

import {
  applyBakeoffJsonEvent,
  capUnifiedDiff,
  createContenderState,
  finalizeContenderMetrics,
  formatCliBakeoffSummary,
  parseNumstat,
  resolveExecutionMode,
  slugifyTask,
} from './lib/bakeoff.js';
import { BAKEOFF_PANEL_HTML, compactBakeoffPanelData } from './lib/panel-html.js';
import { getModelExtensionArgs, resolvePiSpawnSpec, runShellVerify, spawnPiChild } from './lib/spawn.js';
import {
  applyWinnerAsBranch,
  applyWinnerAsPatch,
  captureWorktreeDiff,
  createTempWorktree,
  evaluateRepoReadiness,
  execGit,
  inspectGitRepo,
  isSafeBakeoffWorktreePath,
  removeWorktreeSafe,
} from './lib/worktree.js';
import { createWorktreeBakeoffExtension } from './index.js';

function createFakePi() {
  const handlers = new Map();
  const commands = new Map();
  const registeredTools = [];
  return {
    handlers,
    commands,
    registeredTools,
    on(event, fn) {
      if (!handlers.has(event)) handlers.set(event, []);
      handlers.get(event).push(fn);
    },
    registerCommand(name, spec) {
      commands.set(name, spec);
    },
    registerTool(spec) {
      registeredTools.push(spec);
    },
    async emit(event, payload, ctx) {
      for (const fn of handlers.get(event) || []) {
        await fn(payload, ctx);
      }
    },
  };
}

async function initTempGitRepo() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-bakeoff-repo-'));
  await execGit(dir, ['init', '-b', 'main']);
  await execGit(dir, ['config', 'user.name', 'Test User']);
  await execGit(dir, ['config', 'user.email', 'test@example.invalid']);
  await execGit(dir, ['config', 'commit.gpgsign', 'false']);
  await execGit(dir, ['config', 'core.autocrlf', 'false']);
  await fs.writeFile(path.join(dir, 'app.js'), 'export const value = 1;\n', 'utf8');
  await execGit(dir, ['add', 'app.js']);
  await execGit(dir, ['commit', '-m', 'initial commit']);
  return dir;
}

test('resolveExecutionMode defaults to Parallel for different providers and Sequential for same provider', () => {
  const diff = resolveExecutionMode({ modelA: 'gpu-a/qwen-32b', modelB: 'gpu-b/deepseek-32b', requested: 'auto' });
  assert.equal(diff.parallel, true);
  assert.equal(diff.sameProvider, false);

  const same = resolveExecutionMode({ modelA: 'local/model-1', modelB: 'local/model-2', requested: 'auto' });
  assert.equal(same.parallel, false);
  assert.equal(same.sameProvider, true);

  const forcedPar = resolveExecutionMode({ modelA: 'local/model-1', modelB: 'local/model-2', requested: 'parallel' });
  assert.equal(forcedPar.parallel, true);

  const forcedSeq = resolveExecutionMode({ modelA: 'gpu-a/m1', modelB: 'gpu-b/m2', requested: 'sequential' });
  assert.equal(forcedSeq.parallel, false);

  assert.equal(slugifyTask('Fix Auth Race Condition! #42'), 'fix-auth-race-condition-42');
});

test('evaluateRepoReadiness blocks non-git/unborn repos and guards dirty working trees', () => {
  assert.equal(evaluateRepoReadiness({ isGitRepo: false }).reason, 'not_a_git_repo');
  assert.equal(evaluateRepoReadiness({ isGitRepo: true, hasHead: false }).reason, 'unborn_head');

  const dirty = evaluateRepoReadiness({ isGitRepo: true, hasHead: true, dirtyCount: 2, untrackedCount: 1 });
  assert.equal(dirty.ready, false);
  assert.equal(dirty.needsConfirm, true);
  assert.equal(dirty.reason, 'dirty_working_tree');

  const confirmed = evaluateRepoReadiness({ isGitRepo: true, hasHead: true, dirtyCount: 2, allowDirty: true });
  assert.equal(confirmed.ready, true);

  const clean = evaluateRepoReadiness({ isGitRepo: true, hasHead: true, dirtyCount: 0, untrackedCount: 0 });
  assert.equal(clean.ready, true);
});

test('isSafeBakeoffWorktreePath strictly contains deletions inside os.tmpdir()/pi-bakeoff', () => {
  const base = os.tmpdir();
  const safePath = path.join(base, 'pi-bakeoff', 'run123-a');
  assert.equal(isSafeBakeoffWorktreePath(safePath, base), true);
  assert.equal(isSafeBakeoffWorktreePath(path.join(base, 'pi-bakeoff'), base), false);
  assert.equal(isSafeBakeoffWorktreePath(path.join(base, 'other-dir'), base), false);
  assert.equal(isSafeBakeoffWorktreePath(path.join(base, 'pi-bakeoff', '..', 'escape'), base), false);
  assert.equal(isSafeBakeoffWorktreePath('C:\\workspace\\my-project', base), false);
});

test('applyBakeoffJsonEvent tracks live tool steps, multi-turn token accumulation, TTFT, and error stopReason', () => {
  const st = createContenderState({ slot: 'a', model: 'gpu-a/coder' });
  applyBakeoffJsonEvent(st, JSON.stringify({ type: 'tool_execution_start', toolCallId: 't1', toolName: 'read', args: { path: 'app.js' } }), 50);
  assert.equal(st.toolCallCount, 1);
  assert.equal(st.currentTool, 'read app.js');
  applyBakeoffJsonEvent(st, JSON.stringify({ type: 'tool_execution_end', toolCallId: 't1', toolName: 'read', isError: false, durationMs: 14 }), 70);
  assert.equal(st.steps[0].state, 'done');
  assert.equal(st.steps[0].durationMs, 14);
  assert.equal(st.currentTool, '');

  applyBakeoffJsonEvent(st, JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'Fixed' } }), 120);
  applyBakeoffJsonEvent(st, JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'Fixed app.js' }], usage: { input: 100, output: 30, totalTokens: 130 } } }), 500);
  applyBakeoffJsonEvent(st, JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'All tests pass.' }], usage: { input: 120, output: 20, totalTokens: 140 } } }), 1000);

  finalizeContenderMetrics(st, 2000);
  assert.equal(st.ttftMs, 120);
  assert.equal(st.inputTokens, 220);
  assert.equal(st.outputTokens, 50);
  assert.equal(st.totalTokens, 270);
  assert.equal(st.tokPerSec, 25);
  assert.equal(st.text, 'All tests pass.');

  const num = parseNumstat('12\t3\tsrc/a.js\n-\t-\tassets/img.png\n');
  assert.equal(num.files.length, 2);
  assert.equal(num.insertions, 12);
  assert.equal(num.deletions, 3);
  assert.equal(num.files[1].binary, true);

  const capped = capUnifiedDiff('a'.repeat(500), 140);
  assert.equal(capped.truncated, true);
  assert.match(capped.text, /diff truncated/);
});

test('real git integration: isolated worktrees, branch apply, patch apply, and safe cleanup leave primary repo clean', async () => {
  const repoDir = await initTempGitRepo();
  const worktrees = [];
  try {
    const info = await inspectGitRepo(repoDir);
    assert.equal(info.isGitRepo, true);
    assert.equal(info.hasHead, true);
    assert.equal(info.dirtyCount, 0);

    const wtA = await createTempWorktree({ repoRoot: info.repoRoot, baseCommit: info.baseCommit, runId: `test${Date.now()}`, slot: 'a' });
    const wtB = await createTempWorktree({ repoRoot: info.repoRoot, baseCommit: info.baseCommit, runId: `test${Date.now()}`, slot: 'b' });
    worktrees.push(wtA, wtB);

    // Both contenders edit the same file + create new files independently with zero collision.
    await fs.writeFile(path.join(wtA, 'app.js'), 'export const value = 42;\n', 'utf8');
    await fs.writeFile(path.join(wtA, 'helper-a.js'), 'export const fromA = true;\n', 'utf8');
    await fs.writeFile(path.join(wtB, 'app.js'), 'export const value = 99;\n', 'utf8');

    // Primary repo must remain completely untouched.
    assert.equal(await fs.readFile(path.join(repoDir, 'app.js'), 'utf8'), 'export const value = 1;\n');

    const diffA = await captureWorktreeDiff({ wtPath: wtA, baseCommit: info.baseCommit });
    assert.equal(diffA.hasChanges, true);
    assert.equal(diffA.files.length, 2);
    assert.match(diffA.text, /\+export const value = 42;/);
    assert.match(diffA.text, /helper-a\.js/);

    // Apply Model A as a named branch (primary working tree still untouched!).
    const { branchName, commitSha } = await applyWinnerAsBranch({
      repoRoot: info.repoRoot,
      wtPath: wtA,
      baseCommit: info.baseCommit,
      slug: 'update-val',
      slot: 'a',
      model: 'gpu-a/model-1',
      task: 'Update value',
    });
    assert.equal(branchName, 'bakeoff/update-val-a');
    assert.ok(commitSha.length >= 12);
    assert.equal(await fs.readFile(path.join(repoDir, 'app.js'), 'utf8'), 'export const value = 1;\n');

    // Verify commit on new branch contains both files.
    const { stdout: branchFiles } = await execGit(info.repoRoot, ['show', '--name-only', '--pretty=format:', branchName]);
    assert.match(branchFiles, /app\.js/);
    assert.match(branchFiles, /helper-a\.js/);

    // Apply Model B as a patch onto the clean primary working tree.
    const patchRes = await applyWinnerAsPatch({
      repoRoot: info.repoRoot,
      wtPath: wtB,
      baseCommit: info.baseCommit,
    });
    assert.ok(patchRes.patchBytes > 0);
    assert.equal(await fs.readFile(path.join(repoDir, 'app.js'), 'utf8'), 'export const value = 99;\n');

    // Remove both temp worktrees and verify directories are gone.
    for (const wt of worktrees) {
      const rem = await removeWorktreeSafe(info.repoRoot, wt);
      assert.equal(rem.removed, true);
      await assert.rejects(() => fs.stat(wt));
    }
  } finally {
    for (const wt of worktrees) {
      await removeWorktreeSafe(repoDir, wt).catch(() => {});
    }
    await fs.rm(repoDir, { recursive: true, force: true });
  }
});

test('panel HTML and compacted payload stay strictly offline and under 256 KB even with huge diffs', () => {
  assert.doesNotMatch(BAKEOFF_PANEL_HTML, /https?:\/\//i);
  assert.match(BAKEOFF_PANEL_HTML, /createElement\('pc-working'\)/);
  assert.match(BAKEOFF_PANEL_HTML, /createElement\('pc-status'\)/);
  assert.match(BAKEOFF_PANEL_HTML, /bakeoff-apply-branch/);
  assert.match(BAKEOFF_PANEL_HTML, /bakeoff-apply-patch/);

  const hugeRun = {
    runId: 'r1',
    slug: 'huge',
    status: 'done',
    task: 'Refactor everything',
    verifyCmd: 'npm test',
    parallel: true,
    modeReason: 'Parallel',
    baseBranch: 'main',
    baseCommit: 'abcdef1234567890',
    contenders: ['a', 'b'].map((slot) => ({
      ...createContenderState({ slot, model: `prov-${slot}/model` }),
      status: 'done',
      worktreeActive: true,
      text: 'summary '.repeat(5000),
      verify: { status: 'passed', exitCode: 0, durationMs: 500, output: 'ok\n'.repeat(4000) },
      diff: {
        hasChanges: true,
        files: [{ file: 'big.js', insertions: 1000, deletions: 0 }],
        insertions: 1000,
        deletions: 0,
        truncated: false,
        text: '+line of code\n'.repeat(20_000),
      },
    })),
  };

  const compact = compactBakeoffPanelData(hugeRun);
  const totalBytes = Buffer.byteLength(BAKEOFF_PANEL_HTML, 'utf8') + Buffer.byteLength(JSON.stringify(compact), 'utf8');
  assert.ok(totalBytes < 180 * 1024, `expected total panel payload < 180 KB, got ${totalBytes}`);
});

test('runShellVerify executes verify command and captures exit code + output', async () => {
  const res = await runShellVerify({
    command: 'node -e "console.log(\'verify-ok\')"',
    cwd: os.tmpdir(),
    timeoutMs: 10_000,
  });
  assert.equal(res.status, 'passed');
  assert.equal(res.exitCode, 0);
  assert.match(res.output, /verify-ok/);

  const spec = resolvePiSpawnSpec({ platform: 'win32', env: { ComSpec: 'cmd.exe' }, existsSync: () => false });
  assert.equal(spec.usesCmd, true);
  assert.deepEqual(spec.envOverrides, {});
});

test('resolvePiSpawnSpec reuses Electron executable with ELECTRON_RUN_AS_NODE=1 on clean Windows hosts', async () => {
  assert.deepEqual(getModelExtensionArgs('llama.cpp/qwen3'), ['-e', 'builtin:llama.cpp']);
  assert.deepEqual(getModelExtensionArgs('LLAMA.CPP/model'), ['-e', 'builtin:llama.cpp']);
  assert.deepEqual(getModelExtensionArgs('gpu-a/model'), []);

  const winAgent = 'C:\\Users\\tester\\.pi\\agent';
  const curFile = path.join(winAgent, 'install', 'current-version');
  const pkgJson = path.join(winAgent, 'install', 'releases', '1.5.0', 'node_modules', '@earendil-works', 'pi-coding-agent', 'package.json');
  const cliJs = path.resolve(path.dirname(pkgJson), 'dist/cli.js');
  const launcherJs = path.join(winAgent, 'bin', 'pi-launcher.js');
  const electronExe = 'C:\\Program Files\\PiChamber Desktop\\PiChamber Desktop.exe';
  const files = new Map([
    [curFile, '1.5.0\n'],
    [pkgJson, JSON.stringify({ bin: { pi: 'dist/cli.js' } })],
    [cliJs, '// cli'],
  ]);

  const cliSpec = resolvePiSpawnSpec({
    platform: 'win32',
    env: { PI_CODING_AGENT_DIR: winAgent },
    execPath: electronExe,
    versions: { node: '22.14.0', electron: '35.0.0' },
    existsSync: (p) => files.has(p),
    readFileSync: (p) => files.get(p),
  });
  assert.equal(cliSpec.usesCmd, false);
  assert.equal(cliSpec.command, electronExe);
  assert.deepEqual(cliSpec.argsPrefix, [cliJs]);
  assert.deepEqual(cliSpec.envOverrides, { ELECTRON_RUN_AS_NODE: '1' });

  const launcherSpec = resolvePiSpawnSpec({
    platform: 'win32',
    env: { PI_CODING_AGENT_DIR: winAgent },
    execPath: electronExe,
    versions: { node: '22.14.0', electron: '35.0.0' },
    existsSync: (p) => p === launcherJs,
    readFileSync: () => '',
  });
  assert.equal(launcherSpec.usesCmd, false);
  assert.equal(launcherSpec.command, electronExe);
  assert.deepEqual(launcherSpec.argsPrefix, [launcherJs]);
  assert.deepEqual(launcherSpec.envOverrides, { ELECTRON_RUN_AS_NODE: '1' });

  const nodeSpec = resolvePiSpawnSpec({
    platform: 'win32',
    env: { PI_CODING_AGENT_DIR: winAgent },
    execPath: 'C:\\Program Files\\nodejs\\node.exe',
    versions: { node: '22.14.0' },
    existsSync: (p) => p === launcherJs,
    readFileSync: () => '',
  });
  assert.equal(nodeSpec.command, 'C:\\Program Files\\nodejs\\node.exe');
  assert.deepEqual(nodeSpec.envOverrides, {});

  const nonElectronSpec = resolvePiSpawnSpec({
    platform: 'win32',
    env: { PI_CODING_AGENT_DIR: winAgent },
    execPath: 'C:\\CustomHost\\host.exe',
    versions: { node: '22.14.0' },
    existsSync: (p) => p === launcherJs,
    readFileSync: () => '',
  });
  assert.equal(nonElectronSpec.command, 'node');
  assert.deepEqual(nonElectronSpec.envOverrides, {});

  // Verify spawnPiChild applies envOverrides, sets PI_EXTENSION_CHILD=1, and overwrites case-variant keys on Windows.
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
    child.on('close', (code) => {
      if (code === 0) resolve(stdout);
      else reject(new Error(`child exited ${code}`));
    });
  });
  assert.deepEqual(JSON.parse(out), { e: '1', c: '1' });
});

test('extension runs end-to-end in plain Pi CLI fallback, registers liveness, and cleans up worktrees on timeout and session_shutdown', async () => {
  const savedPiChamber = globalThis.pichamber;
  const livenessSym = Symbol.for('@agegr/pi-web/session-liveness/v1');
  const savedRegistry = globalThis[livenessSym];
  globalThis.pichamber = undefined;

  let livenessReleased = false;
  globalThis[livenessSym] = {
    version: 1,
    register() {
      return () => { livenessReleased = true; };
    },
  };

  const removedPaths = [];
  const fakePi = createFakePi();
  const notifications = [];
  const inputs = ['gpu-a/model-1', 'gpu-b/model-2', 'Add feature X', 'npm test'];
  let inputIdx = 0;

  const ctx = {
    cwd: process.cwd(),
    sessionManager: { getSessionId: () => 's-bake', getSessionFile: () => 's-bake.jsonl' },
    ui: {
      notify: (msg, type) => notifications.push({ msg, type }),
      setStatus: () => {},
      input: async () => inputs[inputIdx++] ?? '',
      select: async (_title, opts) => opts[0],
      confirm: async () => true,
    },
  };

  try {
    const ext = createWorktreeBakeoffExtension({
      gitOps: {
        inspectGitRepo: async () => ({
          isGitRepo: true,
          hasHead: true,
          repoRoot: 'C:\\fake\\repo',
          baseCommit: '1234567890abcdef',
          baseBranch: 'main',
          dirtyCount: 0,
          untrackedCount: 0,
        }),
        createTempWorktree: async ({ slot }) => path.join(os.tmpdir(), 'pi-bakeoff', `mock-${slot}`),
        captureWorktreeDiff: async ({ wtPath }) => ({
          hasChanges: true,
          files: [{ file: 'index.js', insertions: 5, deletions: 1 }],
          insertions: 5,
          deletions: 1,
          text: `diff for ${wtPath}`,
          truncated: false,
          byteLength: 24,
        }),
        applyWinnerAsBranch: async () => ({ branchName: 'bakeoff/add-feature-x-a', commitSha: 'deadbeef1234' }),
        applyWinnerAsPatch: async () => ({ patchBytes: 24 }),
        removeWorktreeSafe: async (_repo, wt) => {
          removedPaths.push(wt);
          return { removed: true, pruned: true };
        },
      },
      runContenderAgent: async ({ model, onEvent }) => {
        if (model === 'gpu-b/model-2') {
          return { status: 'timeout', error: 'Timed out', totalMs: 300_000 };
        }
        onEvent(JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'Done' }], usage: { input: 50, output: 20, totalTokens: 70 } } }), 400);
        return { status: 'done', error: '', totalMs: 500 };
      },
      runVerify: async () => ({ status: 'passed', exitCode: 0, durationMs: 120, output: 'all green' }),
    });

    ext(fakePi);
    assert.equal(fakePi.registeredTools.length, 0);
    await fakePi.emit('session_start', {}, ctx);

    await fakePi.commands.get('bakeoff').handler('', ctx);

    // Timed-out contender B worktree must ALREADY be cleaned up automatically!
    assert.equal(removedPaths.length, 1);
    assert.match(removedPaths[0], /mock-b$/);
    assert.ok(notifications.some((n) => n.msg.includes('Worktree Bakeoff')));

    // Summary helper check.
    assert.match(formatCliBakeoffSummary(null), /No active bakeoff/);

    // Shutting down session removes remaining contender A worktree and releases liveness!
    await fakePi.emit('session_shutdown', {}, ctx);
    assert.equal(removedPaths.length, 2);
    assert.match(removedPaths[1], /mock-a$/);
    assert.equal(livenessReleased, true);
  } finally {
    globalThis.pichamber = savedPiChamber;
    globalThis[livenessSym] = savedRegistry;
  }
});

test('PiChamber mode uses form initial values, confirms apply-branch/discard, and supports /bakeoff discard subcommand without pi.commands', async () => {
  const savedPiChamber = globalThis.pichamber;
  const panels = [];
  let formFieldsSeen = null;
  let confirmCalls = 0;
  const removedPaths = [];
  let branchApplied = false;

  globalThis.pichamber = {
    apiVersion: 1,
    panel: async (_ctx, panel) => { panels.push(panel); },
    form: async (_ctx, _title, fields) => {
      formFieldsSeen = fields;
      return {
        modelA: 'gpu-a/coder-a',
        modelB: 'gpu-b/coder-b',
        task: 'Refactor parser',
        verifyCmd: '',
        executionMode: 'auto',
        timeoutSec: '180',
      };
    },
  };

  // Deliberately omit `.commands` property on `pi` to match real Pi runtime API.
  const registered = new Map();
  const handlers = new Map();
  const realShapePi = {
    on(ev, fn) {
      if (!handlers.has(ev)) handlers.set(ev, []);
      handlers.get(ev).push(fn);
    },
    registerCommand(name, spec) {
      registered.set(name, spec);
    },
  };

  const ctx = {
    cwd: process.cwd(),
    model: { provider: 'gpu-a', id: 'coder-a' },
    sessionManager: { getSessionId: () => 's-pc', getSessionFile: () => 's-pc.jsonl' },
    ui: {
      notify: () => {},
      setStatus: () => {},
      confirm: async () => { confirmCalls += 1; return true; },
    },
  };

  try {
    const ext = createWorktreeBakeoffExtension({
      gitOps: {
        inspectGitRepo: async () => ({
          isGitRepo: true,
          hasHead: true,
          repoRoot: 'C:\\fake\\repo',
          baseCommit: '1234567890abcdef',
          baseBranch: 'main',
          dirtyCount: 0,
          untrackedCount: 0,
        }),
        createTempWorktree: async ({ slot }) => path.join(os.tmpdir(), 'pi-bakeoff', `pc-${slot}`),
        captureWorktreeDiff: async () => ({
          hasChanges: true,
          files: [{ file: 'parser.js', insertions: 10, deletions: 2 }],
          insertions: 10,
          deletions: 2,
          text: '+new code',
          truncated: false,
          byteLength: 9,
        }),
        applyWinnerAsBranch: async () => {
          branchApplied = true;
          return { branchName: 'bakeoff/refactor-parser-a', commitSha: 'abcdef123456' };
        },
        applyWinnerAsPatch: async () => ({ patchBytes: 9 }),
        removeWorktreeSafe: async (_r, wt) => {
          removedPaths.push(wt);
          return { removed: true, pruned: true };
        },
      },
      runContenderAgent: async () => ({ status: 'done', error: '', totalMs: 100 }),
    });

    ext(realShapePi);
    for (const fn of handlers.get('session_start') || []) await fn({}, ctx);
    await registered.get('bakeoff').handler('', ctx);

    assert.ok(Array.isArray(formFieldsSeen) && formFieldsSeen.length === 6);
    for (const f of formFieldsSeen) {
      assert.equal('defaultValue' in f, false, `form field ${f.id} must use initial, not defaultValue`);
    }
    assert.equal(panels[panels.length - 1].badge, 'Ready');

    // Apply Model A as branch -> confirms and cleans up both worktrees.
    await registered.get('bakeoff-apply-branch').handler('a', ctx);
    assert.equal(confirmCalls, 1);
    assert.equal(branchApplied, true);
    assert.equal(removedPaths.length, 2);

    // `/bakeoff discard` subcommand works without relying on pi.commands.
    await registered.get('bakeoff').handler('discard', ctx);
    assert.equal(confirmCalls, 2);
  } finally {
    globalThis.pichamber = savedPiChamber;
  }
});
