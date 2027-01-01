/**
 * Self-contained HTML page rendered inside PiChamber's sandboxed rail panel
 * (`id: 'worktree-bakeoff'`). Zero network calls, zero third-party CDNs,
 * theme CSS variables + `<pc-working>` / `<pc-status>`, per-file diff tabs,
 * list-then-detail (`pichamber.onItem`), Judge verdict view, strictly < 256 KB.
 */

import type {
  BakeoffRun,
  ContenderSlot,
  ContenderStatus,
  DiffFileStat,
  ToolStepState,
} from './bakeoff.ts';
import type { ShellVerifyResult } from './spawn.ts';

export const BAKEOFF_PANEL_SOFT_CAP = 160 * 1024;

export interface CompactToolStep {
  text: string;
  state: ToolStepState;
  durationMs: number | null;
}

export interface CompactContenderData {
  slot: ContenderSlot;
  label: string;
  model: string;
  thinking: string;
  status: ContenderStatus;
  worktreeActive: boolean;
  linkedDeps: string[];
  currentTool: string;
  toolCallCount: number;
  steps: CompactToolStep[];
  text: string;
  error: string;
  ttftMs: number | null;
  totalMs: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  tokPerSec: number | null;
  verify: ShellVerifyResult;
  diff: {
    hasChanges: boolean;
    files: DiffFileStat[];
    insertions: number;
    deletions: number;
    truncated: boolean;
    text: string;
  };
}

export interface CompactJudgeData {
  status: string;
  model: string;
  text: string;
  error: string;
}

export interface CompactBakeoffPanelRunData {
  hasRun: true;
  runId: string;
  slug: string;
  status: string;
  task: string;
  verifyCmd: string;
  bootstrapMode: string;
  usedDirtySnapshot: boolean;
  parallel: boolean;
  modeReason: string;
  baseBranch: string;
  baseCommitShort: string;
  outcomeNotice: string;
  outcomeTone: string;
  actionBusy: boolean;
  judge: CompactJudgeData | null;
  contenders: CompactContenderData[];
}

export type CompactBakeoffPanelData = { hasRun: false } | CompactBakeoffPanelRunData;

/**
 * Shape and strictly bound bakeoff run data so HTML + JSON stay well below
 * PiChamber's 256 KB panel size limit.
 */
export function compactBakeoffPanelData(run: Partial<BakeoffRun> | null | undefined): CompactBakeoffPanelData {
  if (!run) return { hasRun: false };

  const buildPayload = (
    diffLimit: number,
    textLimit: number,
    verifyLimit: number,
    judgeLimit: number,
  ): CompactBakeoffPanelRunData => ({
    hasRun: true,
    runId: String(run.runId || ''),
    slug: String(run.slug || ''),
    status: String(run.status || 'idle'),
    task: String(run.task || '').slice(0, 2000),
    verifyCmd: String(run.verifyCmd || '').slice(0, 400),
    bootstrapMode: String(run.bootstrapMode || 'none'),
    usedDirtySnapshot: Boolean(run.usedDirtySnapshot),
    parallel: Boolean(run.parallel),
    modeReason: String(run.modeReason || ''),
    baseBranch: String(run.baseBranch || ''),
    baseCommitShort: String(run.baseCommit || '').slice(0, 10),
    outcomeNotice: String(run.outcomeNotice || '').slice(0, 400),
    outcomeTone: String(run.outcomeTone || 'info'),
    actionBusy: Boolean(run.actionBusy),
    judge: run.judge
      ? {
        status: String(run.judge.status || 'idle'),
        model: String(run.judge.model || '').slice(0, 140),
        text: String(run.judge.text || '').slice(0, judgeLimit),
        error: String(run.judge.error || '').slice(0, 500),
      }
      : null,
    contenders: (run.contenders || []).map((c) => ({
      slot: c.slot,
      label: c.label,
      model: c.model,
      thinking: String(c.thinking || 'default'),
      status: c.status,
      worktreeActive: Boolean(c.worktreeActive),
      linkedDeps: Array.isArray(c.linkedDeps) ? c.linkedDeps.slice(0, 8) : [],
      currentTool: String(c.currentTool || '').slice(0, 120),
      toolCallCount: Number(c.toolCallCount || 0),
      steps: (c.steps || []).slice(-15).map((s) => ({
        text: String(s.text || '').slice(0, 100),
        state: s.state,
        durationMs: typeof s.durationMs === 'number' ? s.durationMs : null,
      })),
      text: String(c.text || '').slice(0, textLimit),
      error: String(c.error || '').slice(0, 1000),
      ttftMs: typeof c.ttftMs === 'number' ? c.ttftMs : null,
      totalMs: Number(c.totalMs || 0),
      inputTokens: Number(c.inputTokens || 0),
      outputTokens: Number(c.outputTokens || 0),
      totalTokens: Number(c.totalTokens || 0),
      tokPerSec: typeof c.tokPerSec === 'number' ? c.tokPerSec : null,
      verify: {
        status: c.verify?.status || 'skipped',
        exitCode: c.verify?.exitCode ?? null,
        durationMs: Number(c.verify?.durationMs || 0),
        output: String(c.verify?.output || '').slice(-verifyLimit),
      },
      diff: {
        hasChanges: Boolean(c.diff?.hasChanges),
        files: (c.diff?.files || []).slice(0, 30),
        insertions: Number(c.diff?.insertions || 0),
        deletions: Number(c.diff?.deletions || 0),
        truncated: Boolean(c.diff?.truncated) || String(c.diff?.text || '').length > diffLimit,
        text: String(c.diff?.text || '').slice(0, diffLimit),
      },
    })),
  });

  const htmlBytes = Buffer.byteLength(BAKEOFF_PANEL_HTML, 'utf8');
  let payload = buildPayload(22_000, 3_000, 2_500, 3_000);
  if (htmlBytes + Buffer.byteLength(JSON.stringify(payload), 'utf8') > BAKEOFF_PANEL_SOFT_CAP) {
    payload = buildPayload(10_000, 1_500, 1_200, 1_800);
  }
  if (htmlBytes + Buffer.byteLength(JSON.stringify(payload), 'utf8') > BAKEOFF_PANEL_SOFT_CAP) {
    payload = buildPayload(4_000, 800, 600, 1_000);
  }
  return payload;
}

export const BAKEOFF_PANEL_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; }
  body {
    margin: 0;
    padding: 10px;
    font-family: var(--pc-font, system-ui, sans-serif);
    color: var(--pc-fg);
    background: var(--pc-bg);
    font-size: 12.5px;
    line-height: 1.45;
  }
  .stack { display: flex; flex-direction: column; gap: 10px; }
  .toolbar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
  }
  .btn-row { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
  button.btn {
    border: 1px solid var(--pc-border);
    background: var(--pc-surface);
    color: var(--pc-fg);
    border-radius: 6px;
    padding: 4px 9px;
    font-size: 12px;
    cursor: pointer;
  }
  button.btn:hover:not(:disabled) { border-color: var(--pc-accent); }
  button.btn.primary { border-color: var(--pc-accent); color: var(--pc-accent); font-weight: 600; }
  button.btn.danger { border-color: var(--pc-bad); color: var(--pc-bad); }
  button.btn:disabled { opacity: 0.5; cursor: not-allowed; }
  .meta { color: var(--pc-muted); font-size: 11.5px; }
  .mono { font-family: var(--pc-mono, ui-monospace, monospace); font-size: 11.5px; }
  .box {
    border: 1px solid var(--pc-border);
    background: var(--pc-surface);
    border-radius: 8px;
    padding: 8px 10px;
  }
  .banner {
    border: 1px solid var(--pc-accent);
    background: color-mix(in oklab, var(--pc-accent) 10%, var(--pc-surface));
    border-radius: 8px;
    padding: 7px 10px;
    font-size: 12px;
  }
  .banner.good { border-color: var(--pc-good); background: color-mix(in oklab, var(--pc-good) 10%, var(--pc-surface)); }
  .banner.warn { border-color: var(--pc-warn); background: color-mix(in oklab, var(--pc-warn) 10%, var(--pc-surface)); }
  .banner.bad { border-color: var(--pc-bad); background: color-mix(in oklab, var(--pc-bad) 10%, var(--pc-surface)); color: var(--pc-bad); }
  .grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(290px, 1fr));
    gap: 10px;
  }
  .card {
    border: 1px solid var(--pc-border);
    background: var(--pc-surface);
    border-radius: 10px;
    padding: 10px;
    display: flex;
    flex-direction: column;
    gap: 8px;
    min-width: 0;
  }
  .card-head { display: flex; align-items: center; justify-content: space-between; gap: 6px; flex-wrap: wrap; }
  .model-name { font-family: var(--pc-mono, ui-monospace, monospace); font-weight: 600; font-size: 12px; word-break: break-all; }
  .badge {
    display: inline-block;
    border: 1px solid var(--pc-border);
    border-radius: 999px;
    padding: 1px 7px;
    font-size: 10.5px;
    font-weight: 600;
  }
  .badge.pass { border-color: var(--pc-good); color: var(--pc-good); }
  .badge.fail { border-color: var(--pc-bad); color: var(--pc-bad); }
  .badge.warn { border-color: var(--pc-warn); color: var(--pc-warn); }
  .file-tabs { display: flex; flex-wrap: wrap; gap: 4px; }
  .ftab {
    border: 1px solid var(--pc-border);
    background: var(--pc-bg);
    color: var(--pc-muted);
    border-radius: 5px;
    padding: 2px 7px;
    font-family: var(--pc-mono, ui-monospace, monospace);
    font-size: 10.5px;
    cursor: pointer;
  }
  .ftab.active { border-color: var(--pc-accent); color: var(--pc-accent); font-weight: 600; }
  .steps {
    border: 1px solid var(--pc-border);
    background: var(--pc-bg);
    border-radius: 6px;
    padding: 5px 7px;
    max-height: 130px;
    overflow: auto;
    font-family: var(--pc-mono, ui-monospace, monospace);
    font-size: 11px;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .step-line { display: flex; justify-content: space-between; gap: 8px; }
  .step-ok { color: var(--pc-good); }
  .step-fail { color: var(--pc-bad); }
  .step-work { color: var(--pc-accent); }
  .diff-box {
    border: 1px solid var(--pc-border);
    background: var(--pc-bg);
    border-radius: 6px;
    max-height: 280px;
    overflow: auto;
    font-family: var(--pc-mono, ui-monospace, monospace);
    font-size: 11px;
    line-height: 1.38;
    padding: 6px 0;
  }
  .diff-box.tall { max-height: 540px; }
  .dl { padding: 0 8px; white-space: pre; }
  .dl.add { color: var(--pc-good); background: color-mix(in oklab, var(--pc-good) 9%, transparent); }
  .dl.del { color: var(--pc-bad); background: color-mix(in oklab, var(--pc-bad) 9%, transparent); }
  .dl.hunk { color: var(--pc-accent); }
  .dl.hdr { color: var(--pc-muted); font-weight: 600; }
  .err { color: var(--pc-bad); white-space: pre-wrap; word-break: break-word; font-size: 12px; }
  details { border: 1px solid var(--pc-border); border-radius: 6px; padding: 5px 8px; background: var(--pc-bg); }
  summary { cursor: pointer; font-size: 11.5px; color: var(--pc-muted); user-select: none; }
  pre.out { margin: 6px 0 0; white-space: pre-wrap; word-break: break-word; font-size: 11px; max-height: 220px; overflow: auto; }
</style>
</head>
<body>
  <div id="root" class="stack"></div>
  <script>
    const root = document.getElementById('root');
    let currentData = null;
    let selectedSlot = typeof pichamber.item === 'string' ? pichamber.item : null;
    const activeFileBySlot = { a: '__all__', b: '__all__' };

    function el(tag, className, text) {
      const n = document.createElement(tag);
      if (className) n.className = className;
      if (text !== undefined && text !== null) n.textContent = String(text);
      return n;
    }

    function runCmd(cmd, args) {
      pichamber.run(cmd, args).catch(() => {});
    }

    function openSlot(slot) {
      selectedSlot = slot || null;
      if (typeof pichamber.open === 'function') {
        try { pichamber.open('worktree-bakeoff', slot || undefined); } catch {}
      }
      render(currentData);
    }

    function mapStatusState(s) {
      if (s === 'working' || s === 'verifying') return 'working';
      if (s === 'done') return 'done';
      if (s === 'failed' || s === 'timeout') return 'failed';
      if (s === 'cancelled') return 'stopped';
      return 'waiting';
    }

    function formatMetrics(c) {
      const parts = [];
      if (c.totalMs > 0) parts.push((c.totalMs / 1000).toFixed(2) + 's');
      if (typeof c.ttftMs === 'number') parts.push('TTFT ' + c.ttftMs + 'ms');
      if (c.outputTokens > 0) parts.push(c.outputTokens + ' out / ' + c.totalTokens + ' tot');
      if (typeof c.tokPerSec === 'number') parts.push(c.tokPerSec + ' t/s');
      parts.push(c.toolCallCount + ' tool' + (c.toolCallCount === 1 ? '' : 's'));
      return parts.join(' · ');
    }

    function splitDiffByFile(diffText) {
      const map = new Map();
      let currentFile = '';
      let lines = [];
      for (const line of String(diffText || '').split(/\\r?\\n/)) {
        if (line.startsWith('diff --git ')) {
          if (currentFile) map.set(currentFile, lines.join('\\n'));
          const m = /^diff --git "?a\\/(.+?)"? "?b\\/(.+?)"?$/.exec(line);
          currentFile = m ? m[2] : line.slice(11);
          lines = [line];
        } else if (currentFile) {
          lines.push(line);
        }
      }
      if (currentFile) map.set(currentFile, lines.join('\\n'));
      return map;
    }

    function renderDiff(diffText, tall) {
      const wrap = el('div', 'diff-box' + (tall ? ' tall' : ''));
      const lines = String(diffText || '').split(/\\r?\\n/);
      for (const line of lines) {
        let cls = 'dl';
        if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('diff --git')) cls = 'dl hdr';
        else if (line.startsWith('@@')) cls = 'dl hunk';
        else if (line.startsWith('+')) cls = 'dl add';
        else if (line.startsWith('-')) cls = 'dl del';
        wrap.append(el('div', cls, line || ' '));
      }
      return wrap;
    }

    function renderContenderCard(data, c, { fullWidth = false } = {}) {
      const isRunning = data.status === 'running';
      const card = el('div', 'card');

      const ch = el('div', 'card-head');
      const titleWrap = el('div', 'btn-row');
      titleWrap.append(el('span', 'meta', c.label + ' · '), el('span', 'model-name', c.model));
      if (c.thinking && c.thinking !== 'default') {
        titleWrap.append(el('span', 'badge', 'thinking:' + c.thinking));
      }
      const rightHead = el('div', 'btn-row');
      if (!fullWidth) {
        const expBtn = el('button', 'btn', 'Full view');
        expBtn.onclick = () => openSlot(c.slot);
        rightHead.append(expBtn);
      }
      const st = document.createElement('pc-status');
      st.setAttribute('state', mapStatusState(c.status));
      rightHead.append(st);
      ch.append(titleWrap, rightHead);
      card.append(ch);

      card.append(el('div', 'meta', formatMetrics(c) + (c.linkedDeps && c.linkedDeps.length > 0 ? (' · linked: ' + c.linkedDeps.join(', ')) : '')));

      if (c.status === 'working' || c.status === 'verifying') {
        const wk = document.createElement('pc-working');
        wk.setAttribute('label', c.status === 'verifying'
          ? ('Running verify: ' + (data.verifyCmd || 'tests'))
          : (c.currentTool ? ('Tool: ' + c.currentTool) : 'Thinking & coding…'));
        card.append(wk);
      }

      if (c.error) {
        card.append(el('div', 'err', c.error));
      }

      if (c.verify && c.verify.status && c.verify.status !== 'skipped') {
        const vRow = el('div', 'btn-row');
        const vCls = c.verify.status === 'passed' ? 'badge pass' : (c.verify.status === 'failed' || c.verify.status === 'timeout' ? 'badge fail' : 'badge warn');
        vRow.append(el('span', vCls, 'Verify: ' + c.verify.status.toUpperCase() + (c.verify.exitCode !== null ? ' (exit ' + c.verify.exitCode + ')' : '') + ' · ' + (c.verify.durationMs / 1000).toFixed(2) + 's'));
        card.append(vRow);
        if (c.verify.output) {
          const det = document.createElement('details');
          if (fullWidth) det.open = true;
          det.append(el('summary', '', 'Verify output'));
          det.append(el('pre', 'out mono', c.verify.output));
          card.append(det);
        }
      }

      if (c.steps && c.steps.length > 0) {
        const stepBox = el('div', 'steps');
        for (const s of c.steps) {
          const row = el('div', 'step-line');
          const mark = s.state === 'done' ? '✓ ' : (s.state === 'failed' ? '✗ ' : '⋯ ');
          const cls = s.state === 'done' ? 'step-ok' : (s.state === 'failed' ? 'step-fail' : 'step-work');
          row.append(el('span', cls, mark + s.text), el('span', 'meta', typeof s.durationMs === 'number' ? (s.durationMs + 'ms') : ''));
          stepBox.append(row);
        }
        card.append(stepBox);
      }

      // Per-file diff tabs & preview
      if (c.diff && c.diff.hasChanges) {
        const stat = el('div', 'meta mono', 'Diff: ' + c.diff.files.length + ' file(s) · +' + c.diff.insertions + ' / -' + c.diff.deletions + (c.diff.truncated ? ' (capped)' : ''));
        card.append(stat);
        const byFile = splitDiffByFile(c.diff.text);
        if (c.diff.files.length > 1) {
          const tabBar = el('div', 'file-tabs');
          const curSel = activeFileBySlot[c.slot] || '__all__';
          const allBtn = el('button', 'ftab' + (curSel === '__all__' ? ' active' : ''), 'All (' + c.diff.files.length + ')');
          allBtn.onclick = () => { activeFileBySlot[c.slot] = '__all__'; render(data); };
          tabBar.append(allBtn);
          for (const f of c.diff.files.slice(0, 12)) {
            const shortName = String(f.file || '').split('/').pop() || f.file;
            const lbl = shortName + ' +' + (f.insertions || 0) + '/-' + (f.deletions || 0);
            const fb = el('button', 'ftab' + (curSel === f.file ? ' active' : ''), lbl);
            fb.title = f.file;
            fb.onclick = () => { activeFileBySlot[c.slot] = f.file; render(data); };
            tabBar.append(fb);
          }
          card.append(tabBar);
        }
        const chosen = activeFileBySlot[c.slot] || '__all__';
        const shownDiff = chosen !== '__all__' && byFile.has(chosen) ? byFile.get(chosen) : c.diff.text;
        if (shownDiff) {
          card.append(renderDiff(shownDiff, fullWidth));
        }
      } else if (c.status === 'done') {
        card.append(el('div', 'meta', 'No file changes produced.'));
      }

      if (c.text) {
        const det = document.createElement('details');
        if (fullWidth) det.open = true;
        det.append(el('summary', '', 'Agent final notes'));
        det.append(el('pre', 'out', c.text));
        card.append(det);
      }

      if (!isRunning && c.worktreeActive && c.diff && c.diff.hasChanges) {
        const acts = el('div', 'btn-row');
        const brBtn = el('button', 'btn primary', 'Create branch (bakeoff/' + (data.slug || 'task') + '-' + c.slot + ')');
        brBtn.disabled = data.actionBusy;
        brBtn.onclick = () => runCmd('bakeoff-apply-branch', c.slot);
        const patchBtn = el('button', 'btn', 'Apply patch to tree');
        patchBtn.disabled = data.actionBusy;
        patchBtn.onclick = () => runCmd('bakeoff-apply-patch', c.slot);
        const adrBtn = el('button', 'btn', 'Capture ADR');
        adrBtn.disabled = data.actionBusy;
        adrBtn.onclick = () => runCmd('bakeoff-capture-adr', c.slot);
        acts.append(brBtn, patchBtn, adrBtn);
        card.append(acts);
      } else if (!isRunning && c.status === 'done' && c.diff && c.diff.hasChanges) {
        const acts = el('div', 'btn-row');
        const adrBtn = el('button', 'btn', 'Capture Winner as ADR');
        adrBtn.onclick = () => runCmd('bakeoff-capture-adr', c.slot);
        acts.append(adrBtn);
        card.append(acts);
      } else if (!c.worktreeActive && (c.status === 'done' || c.status === 'timeout' || c.status === 'failed')) {
        card.append(el('div', 'meta', 'Temp worktree cleaned up.'));
      }

      return card;
    }

    function render(data) {
      currentData = data;
      root.replaceChildren();
      if (!data || !data.hasRun) {
        const box = el('div', 'box');
        box.append(el('div', 'meta', 'Run /bakeoff to race two full-tool coding models in isolated temporary git worktrees (parallel when on separate providers, sequential when sharing a provider).'));
        const row = el('div', 'btn-row');
        row.style.marginTop = '8px';
        const btn = el('button', 'btn primary', 'Start Bakeoff');
        btn.onclick = () => runCmd('bakeoff-new');
        row.append(btn);
        box.append(row);
        root.append(box);
        return;
      }

      // Focused full-width detail view for slot a or b.
      if (selectedSlot === 'a' || selectedSlot === 'b') {
        const contender = (data.contenders || []).find((c) => c.slot === selectedSlot);
        if (contender) {
          const nav = el('div', 'toolbar');
          const backBtn = el('button', 'btn', '← Side-by-side');
          backBtn.onclick = () => openSlot(null);
          nav.append(backBtn, el('span', 'meta', contender.label + ' full inspection'));
          root.append(nav);
          root.append(renderContenderCard(data, contender, { fullWidth: true }));
          return;
        }
        selectedSlot = null;
      }

      const isRunning = data.status === 'running';
      const anyWorktree = (data.contenders || []).some((c) => c.worktreeActive);

      const head = el('div', 'toolbar');
      const baseMeta = (data.modeReason || '') + ' · base ' + (data.baseBranch || 'detached') + '@' + (data.baseCommitShort || '') + (data.usedDirtySnapshot ? ' (+uncommitted)' : '');
      head.append(el('div', 'meta', baseMeta));
      const controls = el('div', 'btn-row');
      if (isRunning) {
        const cancelBtn = el('button', 'btn danger', 'Cancel race');
        cancelBtn.disabled = data.actionBusy;
        cancelBtn.onclick = () => runCmd('bakeoff-cancel');
        controls.append(cancelBtn);
      } else {
        const judgeBtn = el('button', 'btn', data.judge && data.judge.status === 'working' ? 'Judging…' : 'Judge A vs B');
        judgeBtn.disabled = data.actionBusy || Boolean(data.judge && data.judge.status === 'working');
        judgeBtn.onclick = () => runCmd('bakeoff-judge');
        const newBtn = el('button', 'btn primary', 'New bakeoff');
        newBtn.disabled = data.actionBusy;
        newBtn.onclick = () => runCmd('bakeoff-new');
        controls.append(judgeBtn, newBtn);
        if (anyWorktree) {
          const discBtn = el('button', 'btn danger', 'Discard & cleanup');
          discBtn.disabled = data.actionBusy;
          discBtn.onclick = () => runCmd('bakeoff-discard');
          controls.append(discBtn);
        }
      }
      head.append(controls);
      root.append(head);

      if (data.outcomeNotice) {
        const cls = data.outcomeTone === 'success' ? 'banner good' : (data.outcomeTone === 'error' ? 'banner bad' : (data.outcomeTone === 'warning' ? 'banner warn' : 'banner'));
        root.append(el('div', cls, data.outcomeNotice));
      }

      if (data.judge && data.judge.status && data.judge.status !== 'idle') {
        const jBox = el('div', 'box');
        jBox.append(el('div', 'meta mono', 'Judge verdict' + (data.judge.model ? (' (' + data.judge.model + ')') : '')));
        if (data.judge.status === 'working') {
          const wk = document.createElement('pc-working');
          wk.setAttribute('label', 'Comparing Model A vs Model B…');
          jBox.append(wk);
        } else if (data.judge.error) {
          jBox.append(el('div', 'err', data.judge.error));
        } else if (data.judge.text) {
          const md = document.createElement('pc-markdown');
          md.text = data.judge.text;
          jBox.append(md);
        }
        root.append(jBox);
      }

      const taskBox = el('div', 'box');
      const taskTxt = el('div', '', data.task || '');
      taskTxt.style.whiteSpace = 'pre-wrap';
      taskTxt.style.wordBreak = 'break-word';
      taskBox.append(taskTxt);
      if (data.verifyCmd) {
        const v = el('div', 'meta mono', 'Verify: ' + data.verifyCmd);
        v.style.marginTop = '5px';
        taskBox.append(v);
      }
      root.append(taskBox);

      const grid = el('div', 'grid');
      for (const c of data.contenders || []) {
        grid.append(renderContenderCard(data, c, { fullWidth: false }));
      }
      root.append(grid);
    }

    pichamber.onData(render);
    if (typeof pichamber.onItem === 'function') {
      pichamber.onItem((item) => {
        selectedSlot = item || null;
        render(currentData);
      });
    }
  </script>
</body>
</html>`;
