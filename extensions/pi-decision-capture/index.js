/**
 * pi-decision-capture — PiChamber & Pi CLI extension.
 *
 * Zero default prompt token overhead (no LLM tools, no system-prompt hooks).
 * Turns a session decision into a structured ADR, Deferred/Won't-Do entry,
 * or AGENTS.md rule candidate with (1) why, (2) chosen alternative, and
 * (3) concrete revisit trigger.
 */

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { buildDecisionEntry } from './lib/decision.js';

function getPiChamber() {
  const api = globalThis.pichamber;
  return api && typeof api === 'object' ? api : null;
}

export default function decisionCaptureExtension(pi) {
  const entriesBySlug = new Map();

  const renderEntry = async (ctx, entry) => {
    entriesBySlug.set(entry.slug, entry);
    const pichamber = getPiChamber();
    if (!pichamber?.card) {
      ctx?.ui?.notify?.(entry.markdown, 'info');
      return;
    }
    try {
      await pichamber.card(ctx, {
        id: entry.id,
        title: `${entry.status}: ${entry.title}`,
        blocks: [
          { component: 'code', props: { language: 'markdown', code: entry.markdown } },
        ],
        actions: [
          { label: 'Edit', command: 'capture-edit', args: entry.slug },
          { label: 'Save to .pi/decisions', command: 'capture-save', args: entry.slug, variant: 'outline' },
        ],
      });
    } catch {
      ctx?.ui?.notify?.(entry.markdown, 'info');
    }
  };

  const openForm = async (ctx, existing = null, initialTitle = '') => {
    const pichamber = getPiChamber();
    if (!pichamber?.form) {
      const title = existing?.title || initialTitle || (await ctx?.ui?.input?.('Decision title', '')) || '';
      if (!title) return;
      const why = (await ctx?.ui?.input?.('Why?', existing?.raw?.why || '')) || '';
      const alternative = (await ctx?.ui?.input?.('Chosen alternative', existing?.raw?.alternative || '')) || '';
      const revisitTrigger = (await ctx?.ui?.input?.('Revisit trigger', existing?.raw?.revisitTrigger || '')) || '';
      const entry = buildDecisionEntry({ format: 'deferred', title, why, alternative, revisitTrigger });
      await renderEntry(ctx, entry);
      return;
    }

    const values = await pichamber.form(ctx, existing ? 'Edit captured decision' : 'Capture decision', [
      { id: 'format', label: 'Format', type: 'select', options: ['deferred', 'adr', 'rule'], initial: existing?.format || 'deferred' },
      { id: 'status', label: 'Status', type: 'select', options: ['Deferred', "Won't Do", 'Accepted', 'Proposed'], initial: existing?.status || 'Deferred' },
      { id: 'title', label: 'Title', required: true, initial: existing?.title || initialTitle },
      { id: 'why', label: 'Why (evidence / constraint)', type: 'textarea', required: true, initial: existing?.raw?.why || '' },
      { id: 'alternative', label: 'Chosen alternative (or rule text)', type: 'textarea', initial: existing?.raw?.alternative || '' },
      { id: 'revisitTrigger', label: 'Concrete revisit trigger', type: 'textarea', initial: existing?.raw?.revisitTrigger || '' },
    ]);
    if (!values) return;

    const entry = buildDecisionEntry({
      format: values.format,
      status: values.status,
      title: values.title,
      why: values.why,
      alternative: values.alternative,
      revisitTrigger: values.revisitTrigger,
    });
    entry.raw = {
      why: values.why || '',
      alternative: values.alternative || '',
      revisitTrigger: values.revisitTrigger || '',
    };
    await renderEntry(ctx, entry);
  };

  pi.registerCommand('capture', {
    description: 'Capture a structured ADR, Deferred/Won\'t-Do entry, or AGENTS.md rule',
    handler: async (args, ctx) => {
      await openForm(ctx, null, String(args || '').trim());
    },
  });

  pi.registerCommand('capture-edit', {
    description: 'Edit a captured decision card in place',
    handler: async (args, ctx) => {
      const slug = String(args || '').trim();
      await openForm(ctx, entriesBySlug.get(slug) || null);
    },
  });

  pi.registerCommand('capture-save', {
    description: 'Save a captured decision to .pi/decisions/<date>-<slug>.md',
    handler: async (args, ctx) => {
      const slug = String(args || '').trim();
      const entry = entriesBySlug.get(slug);
      if (!entry) {
        ctx?.ui?.notify?.('Decision entry not found in this session. Create one with /capture.', 'warning');
        return;
      }
      const dir = path.join(ctx?.cwd || process.cwd(), '.pi', 'decisions');
      const filePath = path.join(dir, entry.fileName);
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(filePath, `${entry.markdown}\n`, 'utf-8');
      ctx?.ui?.notify?.(`Saved decision to .pi/decisions/${entry.fileName}`, 'info');
    },
  });
}
