/**
 * Self-contained HTML page rendered inside PiChamber's sandboxed rail panel
 * (`id: 'worktree-bakeoff'`). Zero network calls, zero third-party CDNs,
 * theme CSS variables + `<pc-working>` / `<pc-status>`, strictly under 256 KB.
 */

export const BAKEOFF_PANEL_SOFT_CAP = 160 * 1024;

/**
 * Shape and strictly bound bakeoff run data so HTML + JSON stay well below
 * PiChamber's 256 KB panel size limit.
 */
export function compactBakeoffPanelData(run) {
  if (!run) return { hasRun: false };

  const buildPayload = (diffLimit, textLimit, verifyLimit) => ({
    hasRun: true,
    runId: String(run.runId || ''),
    slug: String(run.slug || ''),
    status: String(run.status || 'idle'),
    task: String(run.task || '').slice(0, 2000),
    verifyCmd: String(run.verifyCmd || '').slice(0, 400),
    parallel: Boolean(run.parallel),
    modeReason: String(run.modeReason || ''),
    baseBranch: String(run.baseBranch || ''),
    baseCommitShort: String(run.baseCommit || '').slice(0, 10),
    outcomeNotice: String(run.outcomeNotice || '').slice(0, 400),
    outcomeTone: String(run.outcomeTone || 'info'),
    actionBusy: Boolean(run.actionBusy),
    contenders: (run.contenders || []).map((c) => ({
      slot: c.slot,
      label: c.label,
      model: c.model,
      status: c.status,
      worktreeActive: Boolean(c.worktreeActive),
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
  let payload = buildPayload(22_000, 3_000, 2_500);
  if (htmlBytes + Buffer.byteLength(JSON.stringify(payload), 'utf8') > BAKEOFF_PANEL_SOFT_CAP) {
    payload = buildPayload(10_000, 1_500, 1_200);
  }
  if (htmlBytes + Buffer.byteLength(JSON.stringify(payload), 'utf8') > BAKEOFF_PANEL_SOFT_CAP) {
    payload = buildPayload(4_000, 800, 600);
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
  .dl { padding: 0 8px; white-space: pre; }
  .dl.add { color: var(--pc-good); background: color-mix(in oklab, var(--pc-good) 9%, transparent); }
  .dl.del { color: var(--pc-bad); background: color-mix(in oklab, var(--pc-bad) 9%, transparent); }
  .dl.hunk { color: var(--pc-accent); }
  .dl.hdr { color: var(--pc-muted); font-weight: 600; }
  .err { color: var(--pc-bad); white-space: pre-wrap; word-break: break-word; font-size: 12px; }
  details { border: 1px solid var(--pc-border); border-radius: 6px; padding: 5px 8px; background: var(--pc-bg); }
  summary { cursor: pointer; font-size: 11.5px; color: var(--pc-muted); user-select: none; }
  pre.out { margin: 6px 0 0; white-space: pre-wrap; word-break: break-word; font-size: 11px; max-height: 180px; overflow: auto; }
</style>
</head>
<body>
  <div id="root" class="stack"></div>
  <script>
    const root = document.getElementById('root');

    function el(tag, className, text) {
      const n = document.createElement(tag);
      if (className) n.className = className;
      if (text !== undefined && text !== null) n.textContent = String(text);
      return n;
    }

    function runCmd(cmd, args) {
      pichamber.run(cmd, args).catch(() => {});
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

    function renderDiff(diffText) {
      const wrap = el('div', 'diff-box');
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

    function render(data) {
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

      const isRunning = data.status === 'running';
      const anyWorktree = (data.contenders || []).some((c) => c.worktreeActive);

      // Header toolbar
      const head = el('div', 'toolbar');
      head.append(el('div', 'meta', (data.modeReason || '') + ' · base ' + (data.baseBranch || 'detached') + '@' + (data.baseCommitShort || '')));
      const controls = el('div', 'btn-row');
      if (isRunning) {
        const cancelBtn = el('button', 'btn danger', 'Cancel race');
        cancelBtn.disabled = data.actionBusy;
        cancelBtn.onclick = () => runCmd('bakeoff-cancel');
        controls.append(cancelBtn);
      } else {
        const newBtn = el('button', 'btn primary', 'New bakeoff');
        newBtn.disabled = data.actionBusy;
        newBtn.onclick = () => runCmd('bakeoff-new');
        controls.append(newBtn);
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

      // Task + verify box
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

      // Side-by-side contender cards
      const grid = el('div', 'grid');
      for (const c of data.contenders || []) {
        const card = el('div', 'card');

        const ch = el('div', 'card-head');
        const titleWrap = el('div', '');
        titleWrap.append(el('span', 'meta', c.label + ' · '), el('span', 'model-name', c.model));
        const st = document.createElement('pc-status');
        st.setAttribute('state', mapStatusState(c.status));
        ch.append(titleWrap, st);
        card.append(ch);

        card.append(el('div', 'meta', formatMetrics(c)));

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

        // Verify badge & output
        if (c.verify && c.verify.status && c.verify.status !== 'skipped') {
          const vRow = el('div', 'btn-row');
          const vCls = c.verify.status === 'passed' ? 'badge pass' : (c.verify.status === 'failed' || c.verify.status === 'timeout' ? 'badge fail' : 'badge warn');
          vRow.append(el('span', vCls, 'Verify: ' + c.verify.status.toUpperCase() + (c.verify.exitCode !== null ? ' (exit ' + c.verify.exitCode + ')' : '') + ' · ' + (c.verify.durationMs / 1000).toFixed(2) + 's'));
          card.append(vRow);
          if (c.verify.output) {
            const det = document.createElement('details');
            det.append(el('summary', '', 'Verify output'));
            det.append(el('pre', 'out mono', c.verify.output));
            card.append(det);
          }
        }

        // Live tool activity log
        if (c.steps && c.steps.length > 0) {
          const stepBox = el('div', 'steps');
          for (const s of c.steps) {
            const row = el('div', 'step-line');
            const mark = s.state === 'done' ? '✓ ' : (s.state === 'failed' ? '✗ ' : '⋯ ');
            const cls = s.state === 'done' ? 'step-ok' : (s.state === 'failed' ? 'step-fail' : 'step-work');
            const left = el('span', cls, mark + s.text);
            const right = el('span', 'meta', typeof s.durationMs === 'number' ? (s.durationMs + 'ms') : '');
            row.append(left, right);
            stepBox.append(row);
          }
          card.append(stepBox);
        }

        // Diff summary & preview
        if (c.diff && c.diff.hasChanges) {
          const stat = el('div', 'meta mono', 'Diff: ' + c.diff.files.length + ' file(s) · +' + c.diff.insertions + ' / -' + c.diff.deletions + (c.diff.truncated ? ' (capped)' : ''));
          card.append(stat);
          if (c.diff.text) {
            card.append(renderDiff(c.diff.text));
          }
        } else if (c.status === 'done') {
          card.append(el('div', 'meta', 'No file changes produced.'));
        }

        // Assistant summary
        if (c.text) {
          const det = document.createElement('details');
          det.append(el('summary', '', 'Agent final notes'));
          det.append(el('pre', 'out', c.text));
          card.append(det);
        }

        // Winner actions (require active worktree + non-running + changes)
        if (!isRunning && c.worktreeActive && c.diff && c.diff.hasChanges) {
          const acts = el('div', 'btn-row');
          const brBtn = el('button', 'btn primary', 'Create branch (bakeoff/' + (data.slug || 'task') + '-' + c.slot + ')');
          brBtn.disabled = data.actionBusy;
          brBtn.onclick = () => runCmd('bakeoff-apply-branch', c.slot);
          const patchBtn = el('button', 'btn', 'Apply patch to tree');
          patchBtn.disabled = data.actionBusy;
          patchBtn.onclick = () => runCmd('bakeoff-apply-patch', c.slot);
          acts.append(brBtn, patchBtn);
          card.append(acts);
        } else if (!c.worktreeActive && (c.status === 'done' || c.status === 'timeout' || c.status === 'failed')) {
          card.append(el('div', 'meta', 'Temp worktree cleaned up.'));
        }

        grid.append(card);
      }
      root.append(grid);
    }

    pichamber.onData(render);
  </script>
</body>
</html>`;
