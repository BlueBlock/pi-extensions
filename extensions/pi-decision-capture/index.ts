/**
 * pi-decision-capture — PiChamber & Pi CLI extension.
 *
 * Zero default prompt token overhead (no LLM tools, no system-prompt hooks).
 * Turns a session decision into a structured ADR (`0001-<slug>.md`),
 * Deferred/Won't-Do entry, or AGENTS.md rule candidate with (1) why,
 * (2) chosen alternative, and (3) concrete revisit trigger.
 *
 * Features:
 * - Persists entries via `pi.appendEntry('pi-decision-capture', ...)` and
 *   rehydrates on `session_start` / `session_tree` so card Edit/Save survive reload.
 * - Auto-numbers ADRs (`0001-<slug>.md`) and prevents silent overwrites via `wx`.
 * - 1-click Append to `AGENTS.md` (with confirmation) for `rule` entries.
 * - `/capture list` scans `.pi/decisions/*.md` and lets you reopen entries in `/capture-edit`.
 * - Listens to `pi.events` (`pi-decision-capture:open`) for cross-extension ADR handoffs.
 */

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import {
  appendRuleToAgentsMarkdown,
  buildDecisionEntry,
  computeNextAdrNumber,
  disambiguateSlug,
  parseDecisionMarkdownFile,
} from './lib/decision.ts';
import type { DecisionEntry, DecisionRawFields, ParsedDecisionEntry } from './lib/decision.ts';

export const ENTRY_TYPE = 'pi-decision-capture';

export type DecisionCapturePiAPI = Pick<PiExtensionAPI, 'registerCommand'> & Partial<PiExtensionAPI>;

interface SerializedDecisionEntry {
  id: string;
  slug: string;
  date: string;
  format: string;
  title: string;
  status: string;
  markdown: string;
  fileName: string;
  savedFileName: string | null;
  raw: DecisionRawFields;
}

interface RawSerializedRecord {
  id?: unknown;
  slug?: unknown;
  date?: unknown;
  format?: unknown;
  title?: unknown;
  status?: unknown;
  markdown?: unknown;
  fileName?: unknown;
  savedFileName?: unknown;
  raw?: unknown;
}

interface ContainedFile {
  safeName: string;
  targetPath: string;
}

function getPiChamber(): PiChamberAPI | null {
  const api = globalThis.pichamber;
  return api && typeof api === 'object' ? api : null;
}

function isNodeErrno(err: unknown, code: string): boolean {
  return Boolean(err && typeof err === 'object' && 'code' in err && (err as { code?: unknown }).code === code);
}

function optionalFormString(
  values: Record<string, string | boolean | undefined>,
  key: string,
): string | undefined {
  const val = values[key];
  return typeof val === 'string' ? val : undefined;
}

function serializeEntry(entry: DecisionEntry): SerializedDecisionEntry {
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

function resolveContainedFile(dir: string, rawName: string): ContainedFile | null {
  const safeName = path.basename(String(rawName || '').trim());
  if (!safeName || safeName === '.' || safeName === '..') return null;
  const resolvedDir = path.resolve(dir);
  const targetPath = path.resolve(resolvedDir, safeName);
  const rel = path.relative(resolvedDir, targetPath);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return { safeName, targetPath };
}

async function writeDecisionFileSafe(dir: string, entry: DecisionEntry): Promise<string> {
  await fs.mkdir(dir, { recursive: true });

  // Re-saving an edit of a decision that already owns a file updates it in place.
  if (entry.savedFileName) {
    const owned = resolveContainedFile(dir, entry.savedFileName);
    if (owned) {
      await fs.writeFile(owned.targetPath, `${entry.markdown}\n`, 'utf-8');
      return owned.safeName;
    }
  }

  // Auto-numbered ADRs (`0001-<slug>.md`, `0002-<slug>.md`, ...) with atomic `wx`.
  if (entry.format === 'adr') {
    let existing: string[] = [];
    try {
      existing = await fs.readdir(dir);
    } catch {}
    const nextNum = computeNextAdrNumber(existing);
    const cleanSlug = entry.slug || 'decision';
    for (let attempt = 0; attempt < 999; attempt += 1) {
      const prefix = String(nextNum + attempt).padStart(4, '0');
      const candidate = resolveContainedFile(dir, `${prefix}-${cleanSlug}.md`);
      if (!candidate) continue;
      try {
        await fs.writeFile(candidate.targetPath, `${entry.markdown}\n`, { encoding: 'utf-8', flag: 'wx' });
        return candidate.safeName;
      } catch (error: unknown) {
        if (isNodeErrno(error, 'EEXIST')) continue;
        throw error;
      }
    }
    throw new Error(`Could not allocate ADR number for ${cleanSlug}`);
  }

  // Brand-new Deferred / Rule save: atomically avoid clobbering an existing same-day file.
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
    } catch (error: unknown) {
      if (isNodeErrno(error, 'EEXIST')) continue;
      throw error;
    }
  }
  throw new Error(`Could not allocate unique decision file name for ${baseName}`);
}

export default function decisionCaptureExtension(pi: DecisionCapturePiAPI): void {
  const entriesBySlug = new Map<string, DecisionEntry>();

  const persistEntry = (entry: DecisionEntry): void => {
    try {
      if (typeof pi?.appendEntry === 'function') {
        pi.appendEntry(ENTRY_TYPE, serializeEntry(entry));
      }
    } catch {
      // Non-fatal in minimal test/CLI environments.
    }
  };

  const rehydrateFromSession = (ctx: PiContext | null | undefined): void => {
    entriesBySlug.clear();
    let branch: PiSessionEntry[] = [];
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
      const rawData = item.data;
      if (!rawData || typeof rawData !== 'object') continue;
      const data = rawData as RawSerializedRecord;
      if (!data.slug) continue;
      const rawObj = data.raw && typeof data.raw === 'object' ? (data.raw as Record<string, unknown>) : null;
      const normalized: DecisionEntry = {
        id: String(data.id || ''),
        slug: String(data.slug),
        date: String(data.date || ''),
        format: String(data.format || 'deferred'),
        title: String(data.title || ''),
        status: String(data.status || 'Deferred'),
        markdown: String(data.markdown || ''),
        fileName: String(data.fileName || ''),
        savedFileName: typeof data.savedFileName === 'string' && data.savedFileName ? data.savedFileName : null,
        raw: rawObj
          ? {
            why: String(rawObj.why || ''),
            alternative: String(rawObj.alternative || ''),
            revisitTrigger: String(rawObj.revisitTrigger || ''),
          }
          : { why: '', alternative: '', revisitTrigger: '' },
      };
      entriesBySlug.set(normalized.slug, normalized);
    }
  };

  const scanDiskDecisions = async (ctx: PiContext | null | undefined): Promise<ParsedDecisionEntry[]> => {
    const dir = path.join(ctx?.cwd || process.cwd(), '.pi', 'decisions');
    let names: string[] = [];
    try {
      names = (await fs.readdir(dir)).filter((n) => /\.md$/i.test(n)).sort();
    } catch {
      return [];
    }

    const parsed: ParsedDecisionEntry[] = [];
    for (const name of names) {
      try {
        const content = await fs.readFile(path.join(dir, name), 'utf8');
        const entry = parseDecisionMarkdownFile(name, content);
        parsed.push(entry);
        if (!entriesBySlug.has(entry.slug)) {
          entriesBySlug.set(entry.slug, entry);
        }
      } catch {
        // Skip unreadable files.
      }
    }
    return parsed;
  };

  if (typeof pi?.on === 'function') {
    pi.on('session_start', (_event: unknown, ctx: PiContext) => {
      rehydrateFromSession(ctx);
    });
    pi.on('session_tree', (_event: unknown, ctx: PiContext) => {
      rehydrateFromSession(ctx);
    });
  }

  const renderEntry = async (
    ctx: PiContext,
    entry: DecisionEntry,
    { persist = true }: { persist?: boolean } = {},
  ): Promise<void> => {
    entriesBySlug.set(entry.slug, entry);
    if (persist) persistEntry(entry);
    const pichamber = getPiChamber();
    if (!pichamber?.card) {
      ctx?.ui?.notify?.(entry.markdown, 'info');
      return;
    }
    const actions: PiChamberCardAction[] = [
      { label: 'Edit', command: 'capture-edit', args: entry.slug },
      { label: 'Save to .pi/decisions', command: 'capture-save', args: entry.slug, variant: 'outline' },
    ];
    if (entry.format === 'rule') {
      actions.push({
        label: 'Append to AGENTS.md',
        command: 'capture-append-agents',
        args: entry.slug,
        variant: 'outline',
      });
    }
    try {
      await pichamber.card(ctx, {
        id: entry.id,
        title: `${entry.status}: ${entry.title}`,
        blocks: [
          { component: 'code', props: { language: 'markdown', code: entry.markdown } },
        ],
        actions,
      });
    } catch {
      ctx?.ui?.notify?.(entry.markdown, 'info');
    }
  };

  const openForm = async (
    ctx: PiContext,
    existing: DecisionEntry | null = null,
    initialTitle = '',
    prefill: PiDecisionCapturePrefill | null = null,
  ): Promise<void> => {
    const pichamber = getPiChamber();
    const seedFormat = existing?.format || prefill?.format || 'deferred';
    const seedStatus = existing?.status || prefill?.status || 'Deferred';
    const seedTitle = existing?.title || prefill?.title || initialTitle || '';
    const seedWhy = existing?.raw?.why || prefill?.why || '';
    const seedAlt = existing?.raw?.alternative || prefill?.alternative || '';
    const seedRevisit = existing?.raw?.revisitTrigger || prefill?.revisitTrigger || '';

    if (!pichamber?.form) {
      const title = seedTitle || (await ctx?.ui?.input?.('Decision title', '')) || '';
      if (!title) return;
      const why = (await ctx?.ui?.input?.('Why?', seedWhy)) || '';
      const alternative = (await ctx?.ui?.input?.('Chosen alternative', seedAlt)) || '';
      const revisitTrigger = (await ctx?.ui?.input?.('Revisit trigger', seedRevisit)) || '';
      const baseEntry = buildDecisionEntry({
        format: seedFormat,
        status: seedStatus,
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
      { id: 'format', label: 'Format', type: 'select', options: ['deferred', 'adr', 'rule'], initial: seedFormat },
      { id: 'status', label: 'Status', type: 'select', options: ['Deferred', "Won't Do", 'Accepted', 'Proposed'], initial: seedStatus },
      { id: 'title', label: 'Title', required: true, initial: seedTitle },
      { id: 'why', label: 'Why (evidence / constraint)', type: 'textarea', required: true, initial: seedWhy },
      { id: 'alternative', label: 'Chosen alternative (or rule text)', type: 'textarea', initial: seedAlt },
      { id: 'revisitTrigger', label: 'Concrete revisit trigger', type: 'textarea', initial: seedRevisit },
    ]);
    if (!values) return;

    const formFormat = optionalFormString(values, 'format');
    const formStatus = optionalFormString(values, 'status');
    const formTitle = optionalFormString(values, 'title');
    const formWhy = optionalFormString(values, 'why');
    const formAlt = optionalFormString(values, 'alternative');
    const formRevisit = optionalFormString(values, 'revisitTrigger');

    const baseEntry = buildDecisionEntry({
      format: formFormat,
      status: formStatus,
      title: formTitle,
      why: formWhy,
      alternative: formAlt,
      revisitTrigger: formRevisit,
      date: existing?.date,
      slug: existing ? existing.slug : undefined,
      id: existing?.id,
      savedFileName: existing?.savedFileName || null,
    });
    const finalEntry = (!existing && entriesBySlug.has(baseEntry.slug))
      ? buildDecisionEntry({
        format: formFormat,
        status: formStatus,
        title: formTitle,
        why: formWhy,
        alternative: formAlt,
        revisitTrigger: formRevisit,
        date: baseEntry.date,
        slug: disambiguateSlug(baseEntry.slug, entriesBySlug),
      })
      : baseEntry;
    finalEntry.raw = {
      why: formWhy || '',
      alternative: formAlt || '',
      revisitTrigger: formRevisit || '',
    };
    await renderEntry(ctx, finalEntry);
  };

  const listDecisions = async (ctx: PiContext): Promise<void> => {
    const entries = await scanDiskDecisions(ctx);
    if (entries.length === 0) {
      ctx?.ui?.notify?.('No decisions recorded under .pi/decisions/ yet. Create one with /capture.', 'info');
      return;
    }

    const pichamber = getPiChamber();
    if (!pichamber?.card) {
      const lines = [
        `Recorded decisions (${entries.length}) in .pi/decisions/:`,
        ...entries.map((e) => `- ${e.fileName} [${e.status}] ${e.title} (revisit: ${e.raw?.revisitTrigger || 'TBD'}) -> /capture-edit ${e.slug}`),
      ];
      ctx?.ui?.notify?.(lines.join('\n'), 'info');
      return;
    }

    try {
      await pichamber.card(ctx, {
        id: 'decision-list',
        title: `Recorded decisions (${entries.length})`,
        blocks: [
          {
            component: 'table',
            props: {
              columns: ['File', 'Status', 'Title', 'Revisit trigger'],
              rows: entries.slice(0, 25).map((e) => [
                e.fileName,
                e.status,
                e.title.slice(0, 60),
                (e.raw?.revisitTrigger || 'TBD').slice(0, 80),
              ]),
            },
          },
        ],
        actions: entries.slice(0, 6).map((e) => ({
          label: `Edit ${e.slug}`.slice(0, 40),
          command: 'capture-edit',
          args: e.slug,
          variant: 'outline',
        })),
      });
    } catch {
      ctx?.ui?.notify?.(entries.map((e) => `${e.fileName}: ${e.title}`).join('\n'), 'info');
    }
  };

  // Cross-extension handoff (e.g., pi-worktree-bakeoff "Capture Winner as ADR").
  try {
    pi?.events?.on?.('pi-decision-capture:open', (payload) => {
      if (!payload || !payload.ctx) return;
      if (typeof payload.ack === 'function') payload.ack();
      void openForm(payload.ctx, null, '', payload.prefill || null);
    });
  } catch {}

  pi.registerCommand('capture', {
    description: 'Capture a structured ADR, Deferred/Won\'t-Do entry, or AGENTS.md rule (/capture [title | list])',
    handler: async (args: string, ctx: PiContext) => {
      const clean = String(args || '').trim();
      if (clean.toLowerCase() === 'list') {
        await listDecisions(ctx);
        return;
      }
      await openForm(ctx, null, clean);
    },
  });

  pi.registerCommand('capture-list', {
    description: 'List recorded decisions under .pi/decisions/*.md',
    handler: async (_args: string, ctx: PiContext) => {
      await listDecisions(ctx);
    },
  });

  pi.registerCommand('capture-edit', {
    description: 'Edit a captured decision card in place',
    handler: async (args: string, ctx: PiContext) => {
      const slug = String(args || '').trim();
      if (slug && !entriesBySlug.has(slug)) {
        rehydrateFromSession(ctx);
        if (!entriesBySlug.has(slug)) {
          await scanDiskDecisions(ctx);
        }
      }
      await openForm(ctx, entriesBySlug.get(slug) || null);
    },
  });

  pi.registerCommand('capture-save', {
    description: 'Save a captured decision to .pi/decisions/ (auto-numbered 0001-*.md for ADRs)',
    handler: async (args: string, ctx: PiContext) => {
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

  pi.registerCommand('capture-append-agents', {
    description: 'Append a captured rule entry under "## Decisions & Rules" in AGENTS.md',
    handler: async (args: string, ctx: PiContext) => {
      const slug = String(args || '').trim();
      if (slug && !entriesBySlug.has(slug)) rehydrateFromSession(ctx);
      const entry = entriesBySlug.get(slug);
      if (!entry) {
        ctx?.ui?.notify?.('Decision entry not found in this session. Create one with /capture.', 'warning');
        return;
      }
      if (typeof ctx?.ui?.confirm === 'function') {
        const confirmed = await ctx.ui.confirm(
          'Append rule to AGENTS.md?',
          `Append "${entry.title}" under "## Decisions & Rules" in AGENTS.md?`,
        );
        if (!confirmed) return;
      }

      const agentsPath = path.join(ctx?.cwd || process.cwd(), 'AGENTS.md');
      let existing = '';
      try {
        existing = await fs.readFile(agentsPath, 'utf8');
      } catch {}

      const { content, alreadyPresent } = appendRuleToAgentsMarkdown(existing, entry.markdown);
      if (alreadyPresent) {
        ctx?.ui?.notify?.('This rule is already present in AGENTS.md.', 'info');
        return;
      }
      await fs.writeFile(agentsPath, content, 'utf8');
      ctx?.ui?.notify?.(`Appended rule "${entry.title}" to AGENTS.md under "## Decisions & Rules".`, 'info');
    },
  });
}
