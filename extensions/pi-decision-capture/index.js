/**
 * pi-decision-capture — PiChamber & Pi CLI extension.
 *
 * Zero default prompt token overhead (no LLM tools, no system-prompt hooks).
 * Turns a session decision into a structured ADR, Deferred/Won't-Do entry,
 * or AGENTS.md rule candidate with (1) why, (2) chosen alternative, and
 * (3) concrete revisit trigger.
 *
 * Persists entries via `pi.appendEntry('pi-decision-capture', ...)` and
 * rehydrates on `session_start` / `session_tree` so card Edit/Save buttons
 * keep working across session reloads, while preventing silent same-day
 * filename overwrites in `.pi/decisions/`.
 */

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { buildDecisionEntry, disambiguateSlug } from './lib/decision.js';

export const ENTRY_TYPE = 'pi-decision-capture';

function getPiChamber() {
  const api = globalThis.pichamber;
  return api && typeof api === 'object' ? api : null;
}

function serializeEntry(entry) {
  return {
    id: entry.id,
    slug: entry.slug,
    date: entry.date,
    format: entry.format,
    title: entry.title,
    status: entry.status,
    markdown: entry.markdown,
    fileName: entry.fileName,
    savedFileName: entry.savedFileName || null,
    raw: {
      why: entry.raw?.why || '',
      alternative: entry.raw?.alternative || '',
      revisitTrigger: entry.raw?.revisitTrigger || '',
    },
  };
}

function resolveContainedFile(dir, rawName) {
  const safeName = path.basename(String(rawName || '').trim());
  if (!safeName || safeName === '.' || safeName === '..') return null;
  const resolvedDir = path.resolve(dir);
  const targetPath = path.resolve(resolvedDir, safeName);
  const rel = path.relative(resolvedDir, targetPath);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return { safeName, targetPath };
}

async function writeDecisionFileSafe(dir, entry) {
  await fs.mkdir(dir, { recursive: true });

  // Re-saving an edit of a decision that already owns a file updates it in place.
  if (entry.savedFileName) {
    const owned = resolveContainedFile(dir, entry.savedFileName);
    if (owned) {
      await fs.writeFile(owned.targetPath, `${entry.markdown}\n`, 'utf-8');
      return owned.safeName;
    }
  }

  // Brand-new save: atomically avoid clobbering an existing same-day file.
  const fallbackName = `${entry.date || 'decision'}-${entry.slug || 'decision'}.md`;
  const resolvedBase = resolveContainedFile(dir, entry.fileName) || resolveContainedFile(dir, fallbackName);
  const baseName = resolvedBase ? resolvedBase.safeName : 'decision.md';
  const ext = path.extname(baseName) || '.md';
  const stem = baseName.slice(0, baseName.length - ext.length) || 'decision';

  for (let n = 1; n <= 999; n += 1) {
    const candidateName = n === 1 ? `${stem}${ext}` : `${stem}-${n}${ext}`;
    const candidate = resolveContainedFile(dir, candidateName);
    if (!candidate) continue;
    try {
      await fs.writeFile(candidate.targetPath, `${entry.markdown}\n`, { encoding: 'utf-8', flag: 'wx' });
      return candidate.safeName;
    } catch (error) {
      if (error && error.code === 'EEXIST') continue;
      throw error;
    }
  }
  throw new Error(`Could not allocate unique decision file name for ${baseName}`);
}

export default function decisionCaptureExtension(pi) {
  const entriesBySlug = new Map();

  const persistEntry = (entry) => {
    try {
      if (typeof pi?.appendEntry === 'function') {
        pi.appendEntry(ENTRY_TYPE, serializeEntry(entry));
      }
    } catch {
      // Non-fatal in minimal test/CLI environments.
    }
  };

  const rehydrateFromSession = (ctx) => {
    entriesBySlug.clear();
    let branch = [];
    try {
      if (typeof ctx?.sessionManager?.getBranch === 'function') {
        branch = ctx.sessionManager.getBranch() || [];
      }
    } catch {
      branch = [];
    }
    for (const item of Array.isArray(branch) ? branch : []) {
      if (!item || typeof item !== 'object') continue;
      if (item.type && item.type !== 'custom') continue;
      if (item.customType !== ENTRY_TYPE) continue;
      const data = item.data;
      if (!data || typeof data !== 'object' || !data.slug) continue;
      const normalized = {
        ...data,
        savedFileName: data.savedFileName || null,
        raw: data.raw && typeof data.raw === 'object'
          ? {
            why: String(data.raw.why || ''),
            alternative: String(data.raw.alternative || ''),
            revisitTrigger: String(data.raw.revisitTrigger || ''),
          }
          : { why: '', alternative: '', revisitTrigger: '' },
      };
      entriesBySlug.set(String(data.slug), normalized);
    }
  };

  if (typeof pi?.on === 'function') {
    pi.on('session_start', (_event, ctx) => {
      rehydrateFromSession(ctx);
    });
    pi.on('session_tree', (_event, ctx) => {
      rehydrateFromSession(ctx);
    });
  }

  const renderEntry = async (ctx, entry, { persist = true } = {}) => {
    entriesBySlug.set(entry.slug, entry);
    if (persist) persistEntry(entry);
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
      const baseEntry = buildDecisionEntry({
        format: existing?.format || 'deferred',
        status: existing?.status || 'Deferred',
        title,
        why,
        alternative,
        revisitTrigger,
        date: existing?.date,
        slug: existing ? existing.slug : undefined,
        id: existing?.id,
        savedFileName: existing?.savedFileName || null,
      });
      const finalEntry = (!existing && entriesBySlug.has(baseEntry.slug))
        ? buildDecisionEntry({
          format: baseEntry.format,
          status: baseEntry.status,
          title,
          why,
          alternative,
          revisitTrigger,
          date: baseEntry.date,
          slug: disambiguateSlug(baseEntry.slug, entriesBySlug),
        })
        : baseEntry;
      finalEntry.raw = { why, alternative, revisitTrigger };
      await renderEntry(ctx, finalEntry);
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

    const baseEntry = buildDecisionEntry({
      format: values.format,
      status: values.status,
      title: values.title,
      why: values.why,
      alternative: values.alternative,
      revisitTrigger: values.revisitTrigger,
      date: existing?.date,
      slug: existing ? existing.slug : undefined,
      id: existing?.id,
      savedFileName: existing?.savedFileName || null,
    });
    const finalEntry = (!existing && entriesBySlug.has(baseEntry.slug))
      ? buildDecisionEntry({
        format: values.format,
        status: values.status,
        title: values.title,
        why: values.why,
        alternative: values.alternative,
        revisitTrigger: values.revisitTrigger,
        date: baseEntry.date,
        slug: disambiguateSlug(baseEntry.slug, entriesBySlug),
      })
      : baseEntry;
    finalEntry.raw = {
      why: values.why || '',
      alternative: values.alternative || '',
      revisitTrigger: values.revisitTrigger || '',
    };
    await renderEntry(ctx, finalEntry);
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
      if (slug && !entriesBySlug.has(slug)) rehydrateFromSession(ctx);
      await openForm(ctx, entriesBySlug.get(slug) || null);
    },
  });

  pi.registerCommand('capture-save', {
    description: 'Save a captured decision to .pi/decisions/<date>-<slug>.md',
    handler: async (args, ctx) => {
      const slug = String(args || '').trim();
      if (slug && !entriesBySlug.has(slug)) rehydrateFromSession(ctx);
      const entry = entriesBySlug.get(slug);
      if (!entry) {
        ctx?.ui?.notify?.('Decision entry not found in this session. Create one with /capture.', 'warning');
        return;
      }
      const dir = path.join(ctx?.cwd || process.cwd(), '.pi', 'decisions');
      const savedName = await writeDecisionFileSafe(dir, entry);
      if (entry.savedFileName !== savedName) {
        entry.savedFileName = savedName;
        entry.fileName = savedName;
        persistEntry(entry);
      }
      ctx?.ui?.notify?.(`Saved decision to .pi/decisions/${savedName}`, 'info');
    },
  });
}
