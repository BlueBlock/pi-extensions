/**
 * Self-contained HTML page rendered inside PiChamber's sandboxed panel frame.
 * Zero network calls, zero CDNs, uses only theme CSS variables and PiChamber
 * custom elements (`<pc-working>`, `<pc-status>`, `<pc-markdown>`).
 */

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
  .card-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
  .model { font-family: var(--pc-mono, ui-monospace, monospace); font-weight: 600; font-size: 12px; word-break: break-all; }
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

      const head = document.createElement('div');
      head.className = 'head';
      const meta = document.createElement('div');
      meta.className = 'meta';
      meta.textContent = (data.parallel ? 'Parallel' : 'Sequential (VRAM-safe)') + ' · no tools · ' + data.results.length + ' model(s)';

      const controls = document.createElement('div');
      controls.className = 'tabs';
      const gridBtn = document.createElement('button');
      gridBtn.className = 'tab' + (viewMode === 'grid' ? ' active' : '');
      gridBtn.textContent = 'Side by side';
      gridBtn.onclick = () => { viewMode = 'grid'; render(data); };
      const newBtn = document.createElement('button');
      newBtn.className = 'tab';
      newBtn.textContent = 'New run';
      newBtn.onclick = () => pichamber.run('compare').catch(() => {});
      controls.append(gridBtn, newBtn);
      head.append(meta, controls);

      const promptBox = document.createElement('div');
      promptBox.className = 'prompt';
      promptBox.textContent = data.prompt || '';

      const grid = document.createElement('div');
      grid.className = 'grid';
      if (viewMode !== 'grid') grid.style.gridTemplateColumns = '1fr';

      for (const r of data.results) {
        const card = document.createElement('div');
        card.className = 'card';

        const ch = document.createElement('div');
        ch.className = 'card-head';
        const name = document.createElement('span');
        name.className = 'model';
        name.textContent = r.model || '';
        const status = document.createElement('pc-status');
        status.setAttribute('state', r.status === 'done' ? 'done' : (r.status === 'failed' ? 'failed' : (r.status === 'working' ? 'working' : 'waiting')));
        ch.append(name, status);

        const metrics = document.createElement('div');
        metrics.className = 'metrics';
        metrics.textContent = formatMetrics(r);

        card.append(ch);
        if (metrics.textContent) card.append(metrics);

        if (r.status === 'working') {
          const working = document.createElement('pc-working');
          working.setAttribute('label', 'Running…');
          card.append(working);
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
          const useBtn = document.createElement('button');
          useBtn.className = 'btn';
          useBtn.textContent = 'Switch to model';
          useBtn.onclick = () => pichamber.run('compare-use-model', r.model).catch(() => {});
          acts.append(useBtn);
          card.append(acts);
        }

        grid.append(card);
      }

      root.append(head, promptBox, grid);
    }

    pichamber.onData(render);
  </script>
</body>
</html>`;
