/**
 * Self-contained HTML page rendered inside PiChamber's sandboxed panel frame.
 * Zero network calls, zero CDNs, uses only theme CSS variables and PiChamber
 * custom elements (`<pc-working>`, `<pc-status>`, `<pc-markdown>`).
 * Supports Blind A/B masking, Copy, Load into composer, and Judge summary.
 */

export const COMPARE_PANEL_SOFT_CAP = 180 * 1024;

export interface ComparePanelJudgeInput {
  status?: string;
  model?: string;
  text?: string;
  error?: string;
}

export interface ComparePanelVariantInput {
  id?: string;
  model?: string;
  thinking?: string;
  status?: string;
  text?: string;
  truncated?: boolean;
  error?: string;
  totalMs?: number;
  ttftMs?: number | null;
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  tokPerSec?: number | null;
}

export interface ComparePanelRunInput {
  prompt?: string;
  parallel?: boolean;
  running?: boolean;
  blind?: boolean;
  revealed?: boolean;
  winnerIndex?: number | null;
  judge?: ComparePanelJudgeInput | null;
  results?: readonly ComparePanelVariantInput[];
}

export interface ComparePanelJudgeData {
  status: string;
  model: string;
  text: string;
  error: string;
}

export interface ComparePanelVariantData {
  index: number;
  id: string;
  model: string;
  thinking: string;
  status: string;
  text: string;
  truncated: boolean;
  error: string;
  totalMs: number;
  ttftMs: number | null;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  tokPerSec: number | null;
}

export interface ComparePanelData {
  prompt: string;
  parallel: boolean;
  running: boolean;
  blind: boolean;
  revealed: boolean;
  winnerIndex: number | null;
  judge: ComparePanelJudgeData | null;
  results: ComparePanelVariantData[];
}

/**
 * Bound panel data so HTML + JSON always stay comfortably below PiChamber's
 * 256 KB panel size limit even with 4 large model outputs.
 * When `run.blind && !run.revealed`, masks all real model identifiers from the DOM.
 */
export function compactComparePanelData(run: ComparePanelRunInput | null | undefined): ComparePanelData {
  if (!run || !Array.isArray(run.results)) {
    return { prompt: '', parallel: false, running: false, blind: false, revealed: true, winnerIndex: null, judge: null, results: [] };
  }

  const maskBlind = Boolean(run.blind && !run.revealed);
  const results = run.results;

  const buildPayload = (
    promptLimit: number,
    textLimit: number,
    errorLimit: number,
    judgeLimit: number,
  ): ComparePanelData => ({
    prompt: String(run.prompt || '').slice(0, promptLimit),
    parallel: Boolean(run.parallel),
    running: Boolean(run.running),
    blind: Boolean(run.blind),
    revealed: !maskBlind,
    winnerIndex: typeof run.winnerIndex === 'number' && Number.isInteger(run.winnerIndex) ? run.winnerIndex : null,
    judge: run.judge
      ? {
        status: String(run.judge.status || 'idle'),
        model: maskBlind ? 'Judge' : String(run.judge.model || '').slice(0, 140),
        text: String(run.judge.text || '').slice(0, judgeLimit),
        error: String(run.judge.error || '').slice(0, 500),
      }
      : null,
    results: results.slice(0, 4).map((r, idx): ComparePanelVariantData => ({
      index: idx,
      id: maskBlind ? `candidate-${idx + 1}` : String(r.id || '').slice(0, 64),
      model: maskBlind ? `Candidate ${idx + 1}` : String(r.model || '').slice(0, 160),
      thinking: maskBlind ? 'default' : String(r.thinking || 'default'),
      status: String(r.status || 'waiting'),
      text: String(r.text || '').slice(0, textLimit),
      truncated: Boolean(r.truncated) || String(r.text || '').length > textLimit,
      error: String(r.error || '').slice(0, errorLimit),
      totalMs: Number(r.totalMs || 0),
      ttftMs: typeof r.ttftMs === 'number' ? r.ttftMs : null,
      inputTokens: Number(r.inputTokens || 0),
      outputTokens: Number(r.outputTokens || 0),
      totalTokens: Number(r.totalTokens || 0),
      tokPerSec: typeof r.tokPerSec === 'number' ? r.tokPerSec : null,
    })),
  });

  const htmlBytes = Buffer.byteLength(COMPARE_PANEL_HTML, 'utf8');
  let payload = buildPayload(4_000, 32_000, 2_000, 2_500);
  if (htmlBytes + Buffer.byteLength(JSON.stringify(payload), 'utf8') > COMPARE_PANEL_SOFT_CAP) {
    payload = buildPayload(2_000, 16_000, 1_200, 1_500);
  }
  if (htmlBytes + Buffer.byteLength(JSON.stringify(payload), 'utf8') > COMPARE_PANEL_SOFT_CAP) {
    payload = buildPayload(1_000, 8_000, 800, 800);
  }
  return payload;
}

export const COMPARE_PANEL_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; }
  body {
    margin: 0;
    padding: 12px;
    font-family: var(--pc-font, system-ui, sans-serif);
    color: var(--pc-fg);
    background: var(--pc-bg);
    font-size: 13px;
    line-height: 1.45;
  }
  .head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 10px; }
  .meta { color: var(--pc-muted); font-size: 12px; }
  .prompt {
    padding: 8px 10px;
    border-radius: 8px;
    border: 1px solid var(--pc-border);
    background: var(--pc-surface);
    margin-bottom: 10px;
    white-space: pre-wrap;
    word-break: break-word;
  }
  .judge-box {
    padding: 8px 10px;
    border-radius: 8px;
    border: 1px solid var(--pc-accent);
    background: var(--pc-surface);
    margin-bottom: 10px;
  }
  .tabs { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 10px; }
  .tab {
    border: 1px solid var(--pc-border);
    background: var(--pc-surface);
    color: var(--pc-fg);
    border-radius: 999px;
    padding: 4px 10px;
    font-size: 12px;
    cursor: pointer;
  }
  .tab.active {
    border-color: var(--pc-accent);
    color: var(--pc-accent);
  }
  .tab.danger {
    border-color: var(--pc-bad);
    color: var(--pc-bad);
  }
  .tab:disabled {
    opacity: 0.5;
    cursor: default;
  }
  .grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(260px, 1fr));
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
  .card.winner {
    border-color: var(--pc-good);
  }
  .card-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
  .model { font-family: var(--pc-mono, ui-monospace, monospace); font-weight: 600; font-size: 12px; word-break: break-all; }
  .pill {
    border: 1px solid var(--pc-border);
    border-radius: 999px;
    padding: 1px 7px;
    font-size: 10.5px;
    color: var(--pc-muted);
  }
  .pill.win { border-color: var(--pc-good); color: var(--pc-good); font-weight: 600; }
  .metrics { color: var(--pc-muted); font-size: 11px; }
  .err { color: var(--pc-bad); white-space: pre-wrap; word-break: break-word; font-size: 12px; }
  .actions { display: flex; gap: 6px; margin-top: 4px; flex-wrap: wrap; }
  button.btn {
    border: 1px solid var(--pc-border);
    background: var(--pc-bg);
    color: var(--pc-fg);
    border-radius: 6px;
    padding: 4px 9px;
    font-size: 12px;
    cursor: pointer;
  }
  button.btn.primary { border-color: var(--pc-accent); color: var(--pc-accent); font-weight: 600; }
</style>
</head>
<body>
  <div id="root"></div>
  <script>
    const root = document.getElementById('root');
    let viewMode = 'grid';

    function formatMetrics(r) {
      const parts = [];
      if (typeof r.totalMs === 'number' && r.totalMs > 0) parts.push((r.totalMs / 1000).toFixed(2) + 's');
      if (typeof r.ttftMs === 'number') parts.push('TTFT ' + r.ttftMs + 'ms');
      if (r.outputTokens > 0) parts.push(r.outputTokens + ' tok');
      if (typeof r.tokPerSec === 'number') parts.push(r.tokPerSec + ' t/s');
      return parts.join(' · ');
    }

    function copyText(text, btn) {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        navigator.clipboard.writeText(text).then(() => {
          const orig = btn.textContent;
          btn.textContent = 'Copied!';
          setTimeout(() => { btn.textContent = orig; }, 1200);
        }).catch(() => {});
      }
    }

    function render(data) {
      root.replaceChildren();
      if (!data || !Array.isArray(data.results) || data.results.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'meta';
        empty.textContent = 'Run /compare to compare 2–4 local models side by side (sequential and no-tools by default).';
        const btn = document.createElement('button');
        btn.className = 'btn';
        btn.style.marginTop = '8px';
        btn.textContent = 'New comparison';
        btn.onclick = () => pichamber.run('compare').catch(() => {});
        root.append(empty, btn);
        return;
      }

      const isRunning = Boolean(data.running) || data.results.some((r) => r.status === 'working' || r.status === 'waiting');
      const doneCount = data.results.filter((r) => r.status === 'done').length;
      const isBlindMasked = Boolean(data.blind && !data.revealed);

      const head = document.createElement('div');
      head.className = 'head';
      const meta = document.createElement('div');
      meta.className = 'meta';
      meta.textContent = (data.parallel ? 'Parallel' : 'Sequential (VRAM-safe)')
        + ' · no tools · ' + data.results.length + ' model(s)'
        + (data.blind ? (isBlindMasked ? ' · Blind A/B' : ' · Blind A/B (revealed)') : '');

      const controls = document.createElement('div');
      controls.className = 'tabs';
      const gridBtn = document.createElement('button');
      gridBtn.className = 'tab' + (viewMode === 'grid' ? ' active' : '');
      gridBtn.textContent = 'Side by side';
      gridBtn.onclick = () => { viewMode = 'grid'; render(data); };
      const stackBtn = document.createElement('button');
      stackBtn.className = 'tab' + (viewMode === 'stack' ? ' active' : '');
      stackBtn.textContent = 'Stacked';
      stackBtn.onclick = () => { viewMode = 'stack'; render(data); };
      const newBtn = document.createElement('button');
      newBtn.className = 'tab';
      newBtn.textContent = 'New run';
      newBtn.disabled = isRunning;
      newBtn.onclick = () => pichamber.run('compare').catch(() => {});
      controls.append(gridBtn, stackBtn, newBtn);

      if (!isRunning && doneCount >= 2) {
        const judgeBtn = document.createElement('button');
        judgeBtn.className = 'tab';
        judgeBtn.textContent = data.judge && data.judge.status === 'working' ? 'Judging…' : 'Judge summary';
        judgeBtn.disabled = Boolean(data.judge && data.judge.status === 'working');
        judgeBtn.onclick = () => pichamber.run('compare-judge').catch(() => {});
        controls.append(judgeBtn);
      }

      if (isBlindMasked && !isRunning) {
        const revBtn = document.createElement('button');
        revBtn.className = 'tab active';
        revBtn.textContent = 'Reveal models';
        revBtn.onclick = () => pichamber.run('compare-reveal').catch(() => {});
        controls.append(revBtn);
      }

      if (isRunning) {
        const cancelBtn = document.createElement('button');
        cancelBtn.className = 'tab danger';
        cancelBtn.textContent = 'Cancel';
        cancelBtn.onclick = () => pichamber.run('compare-cancel').catch(() => {});
        controls.append(cancelBtn);
      }

      head.append(meta, controls);

      const promptBox = document.createElement('div');
      promptBox.className = 'prompt';
      promptBox.textContent = data.prompt || '';

      root.append(head, promptBox);

      if (data.judge && data.judge.status && data.judge.status !== 'idle') {
        const jb = document.createElement('div');
        jb.className = 'judge-box';
        const jm = document.createElement('div');
        jm.className = 'meta';
        jm.textContent = 'Judge summary' + (data.judge.model ? (' (' + data.judge.model + ')') : '');
        jb.append(jm);
        if (data.judge.status === 'working') {
          const wk = document.createElement('pc-working');
          wk.setAttribute('label', 'Evaluating candidate responses…');
          jb.append(wk);
        } else if (data.judge.error) {
          const err = document.createElement('div');
          err.className = 'err';
          err.textContent = data.judge.error;
          jb.append(err);
        } else if (data.judge.text) {
          const md = document.createElement('pc-markdown');
          md.text = data.judge.text;
          jb.append(md);
        }
        root.append(jb);
      }

      const grid = document.createElement('div');
      grid.className = 'grid';
      if (viewMode !== 'grid') grid.style.gridTemplateColumns = '1fr';

      for (const r of data.results) {
        const isWinner = typeof data.winnerIndex === 'number' && data.winnerIndex === r.index;
        const card = document.createElement('div');
        card.className = 'card' + (isWinner ? ' winner' : '');

        const ch = document.createElement('div');
        ch.className = 'card-head';
        const titleWrap = document.createElement('div');
        titleWrap.style.display = 'flex';
        titleWrap.style.alignItems = 'center';
        titleWrap.style.gap = '6px';
        titleWrap.style.flexWrap = 'wrap';
        const name = document.createElement('span');
        name.className = 'model';
        name.textContent = r.model || '';
        titleWrap.append(name);
        if (r.thinking && r.thinking !== 'default') {
          const tp = document.createElement('span');
          tp.className = 'pill';
          tp.textContent = 'thinking:' + r.thinking;
          titleWrap.append(tp);
        }
        if (isWinner) {
          const wp = document.createElement('span');
          wp.className = 'pill win';
          wp.textContent = 'Winner';
          titleWrap.append(wp);
        }
        const status = document.createElement('pc-status');
        status.setAttribute('state', r.status === 'done' ? 'done' : (r.status === 'failed' ? 'failed' : (r.status === 'working' ? 'working' : 'waiting')));
        ch.append(titleWrap, status);

        const metrics = document.createElement('div');
        metrics.className = 'metrics';
        metrics.textContent = formatMetrics(r);

        card.append(ch);
        if (metrics.textContent) card.append(metrics);

        if (r.status === 'working') {
          const working = document.createElement('pc-working');
          working.setAttribute('label', 'Running…');
          card.append(working);
          if (r.text) {
            const liveMd = document.createElement('pc-markdown');
            liveMd.text = r.text;
            card.append(liveMd);
          }
        } else if (r.status === 'failed') {
          const err = document.createElement('div');
          err.className = 'err';
          err.textContent = r.error || 'Run failed';
          card.append(err);
        } else if (r.text) {
          const md = document.createElement('pc-markdown');
          md.text = r.text;
          card.append(md);
        }

        if (r.status === 'done') {
          const acts = document.createElement('div');
          acts.className = 'actions';
          if (isBlindMasked) {
            const pickBtn = document.createElement('button');
            pickBtn.className = 'btn primary';
            pickBtn.textContent = 'Reveal & Pick Winner';
            pickBtn.onclick = () => pichamber.run('compare-reveal', String(r.index)).catch(() => {});
            acts.append(pickBtn);
          } else {
            const useBtn = document.createElement('button');
            useBtn.className = 'btn primary';
            useBtn.textContent = 'Switch to model';
            useBtn.onclick = () => pichamber.run('compare-use-model', r.model).catch(() => {});
            acts.append(useBtn);
          }
          if (r.text) {
            const copyBtn = document.createElement('button');
            copyBtn.className = 'btn';
            copyBtn.textContent = 'Copy';
            copyBtn.onclick = () => copyText(r.text, copyBtn);
            const loadBtn = document.createElement('button');
            loadBtn.className = 'btn';
            loadBtn.textContent = 'Load into composer';
            loadBtn.onclick = () => pichamber.run('compare-load-composer', String(r.index)).catch(() => {});
            acts.append(copyBtn, loadBtn);
          }
          card.append(acts);
        }

        grid.append(card);
      }

      root.append(grid);
    }

    pichamber.onData(render);
  </script>
</body>
</html>`;
