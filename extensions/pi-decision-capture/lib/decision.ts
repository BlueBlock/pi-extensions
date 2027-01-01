/**
 * Pure formatters, parsers, ADR numbering, and AGENTS.md append helpers for
 * pi-decision-capture.
 */

export type DecisionFormat = 'deferred' | 'adr' | 'rule';

export interface DecisionRawFields {
  why: string;
  alternative: string;
  revisitTrigger: string;
}

export interface DecisionEntry {
  id: string;
  slug: string;
  date: string;
  format: DecisionFormat | string;
  title: string;
  status: string;
  markdown: string;
  fileName: string;
  savedFileName: string | null;
  raw?: DecisionRawFields;
}

export interface ParsedDecisionEntry extends DecisionEntry {
  raw: DecisionRawFields;
}

export interface BuildDecisionEntryOptions {
  format?: DecisionFormat | string;
  title?: string;
  why?: string;
  alternative?: string;
  revisitTrigger?: string;
  status?: string;
  date?: string;
  slug?: string;
  id?: string;
  savedFileName?: string | null;
}

export interface AppendRuleResult {
  content: string;
  alreadyPresent: boolean;
}

export function slugify(value: unknown, fallback = 'decision'): string {
  const slug = String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return slug || fallback;
}

export function disambiguateSlug(
  baseSlug: string,
  existingSlugs: { has(key: string): boolean } | null | undefined,
): string {
  const cleanBase = slugify(baseSlug);
  if (!existingSlugs || !existingSlugs.has(cleanBase)) return cleanBase;
  for (let n = 2; n <= 999; n += 1) {
    const suffix = `-${n}`;
    const candidate = `${cleanBase.slice(0, 48 - suffix.length)}${suffix}`;
    if (!existingSlugs.has(candidate)) return candidate;
  }
  return `${cleanBase.slice(0, 38)}-${Date.now().toString(36).slice(-6)}`;
}

export function buildDecisionEntry({
  format = 'deferred',
  title = '',
  why = '',
  alternative = '',
  revisitTrigger = '',
  status = 'Deferred',
  date = new Date().toISOString().slice(0, 10),
  slug: explicitSlug = '',
  id: explicitId = '',
  savedFileName = null,
}: BuildDecisionEntryOptions = {}): DecisionEntry {
  const cleanTitle = String(title || 'Untitled decision').trim();
  const cleanWhy = String(why || '(not recorded)').trim();
  const cleanAlt = String(alternative || 'None').trim();
  const cleanRevisit = String(revisitTrigger || 'TBD').trim();
  const slug = explicitSlug ? slugify(explicitSlug) : slugify(cleanTitle);

  let markdown = '';
  if (format === 'adr') {
    markdown = [
      `# ${cleanTitle}`,
      '',
      `- **Date:** ${date}`,
      `- **Status:** ${status}`,
      '',
      '## Context & Why',
      cleanWhy,
      '',
      '## Chosen Alternative',
      cleanAlt,
      '',
      '## Revisit Trigger',
      cleanRevisit,
    ].join('\n');
  } else if (format === 'rule') {
    markdown = [
      `### ${cleanTitle}`,
      `- **Rule:** ${cleanAlt}`,
      `- **Why:** ${cleanWhy}`,
      `- **Revisit when:** ${cleanRevisit}`,
    ].join('\n');
  } else {
    markdown = [
      `### ${status}: ${cleanTitle} (${date})`,
      `- **Why:** ${cleanWhy}`,
      `- **Chosen alternative:** ${cleanAlt}`,
      `- **Revisit trigger:** ${cleanRevisit}`,
    ].join('\n');
  }

  return {
    id: (explicitId ? String(explicitId) : `decision-${slug}`).slice(0, 64),
    slug,
    date,
    format,
    title: cleanTitle,
    status,
    markdown,
    fileName: `${date}-${slug}.md`,
    savedFileName: savedFileName || null,
  };
}

/**
 * Compute the next 4-digit ADR sequence number (`0001`, `0002`, ...) from
 * existing filenames in `.pi/decisions/`.
 */
export function computeNextAdrNumber(existingFileNames: readonly string[] = []): number {
  let maxNum = 0;
  for (const name of Array.isArray(existingFileNames) ? existingFileNames : []) {
    const clean = String(name || '').trim();
    // Skip dated decision files (`YYYY-MM-DD-...md`) so calendar years are never mistaken for ADR numbers.
    if (/^\d{4}-\d{2}-\d{2}-/.test(clean)) continue;
    const m = /^(\d{4})-.+\.md$/i.exec(clean);
    if (!m) continue;
    const n = Number(m[1]);
    if (Number.isInteger(n) && n > maxNum) maxNum = n;
  }
  return maxNum + 1;
}

/**
 * Parse a saved `.pi/decisions/*.md` file back into an editable decision entry
 * for `/capture list` and `/capture-edit <slug>`.
 */
export function parseDecisionMarkdownFile(fileName: string, content: string): ParsedDecisionEntry {
  const cleanFile = String(fileName || '').trim();
  const raw = String(content || '').trim();
  const stem = cleanFile.replace(/\.md$/i, '');
  const datePrefix = /^(\d{4}-\d{2}-\d{2})-(.+)$/.exec(stem);
  const adrPrefix = /^(\d{4})-(.+)$/.exec(stem);
  const slug = slugify(datePrefix ? datePrefix[2] : (adrPrefix ? adrPrefix[2] : stem));
  let date = datePrefix ? datePrefix[1] : new Date().toISOString().slice(0, 10);

  let format: DecisionFormat = 'deferred';
  let status = 'Deferred';
  let title = slug;
  let why = '';
  let alternative = '';
  let revisitTrigger = '';

  const adrTitle = /^#\s+(.+)$/m.exec(raw);
  const deferredHead = /^###\s+([^:]+):\s+(.+?)(?:\s+\((\d{4}-\d{2}-\d{2})\))?$/m.exec(raw);
  const ruleHead = /^###\s+(.+)$/m.exec(raw);

  if (adrTitle && /##\s+Context & Why/i.test(raw)) {
    format = 'adr';
    title = adrTitle[1].trim();
    const dMatch = /^-\s+\*\*Date:\*\*\s*(.+)$/m.exec(raw);
    const sMatch = /^-\s+\*\*Status:\*\*\s*(.+)$/m.exec(raw);
    if (dMatch) date = dMatch[1].trim();
    if (sMatch) status = sMatch[1].trim();
    const sec = (heading: string): string => {
      const re = new RegExp(`##\\s+${heading}\\s*\\r?\\n([\\s\\S]*?)(?=\\r?\\n##\\s+|$)`, 'i');
      const m = re.exec(raw);
      return m ? m[1].trim() : '';
    };
    why = sec('Context & Why');
    alternative = sec('Chosen Alternative');
    revisitTrigger = sec('Revisit Trigger');
  } else if (/^-\s+\*\*Rule:\*\*/m.test(raw)) {
    format = 'rule';
    status = 'Accepted';
    if (ruleHead) title = ruleHead[1].trim();
    alternative = (/^-\s+\*\*Rule:\*\*\s*(.+)$/m.exec(raw)?.[1] || '').trim();
    why = (/^-\s+\*\*Why:\*\*\s*(.+)$/m.exec(raw)?.[1] || '').trim();
    revisitTrigger = (/^-\s+\*\*Revisit when:\*\*\s*(.+)$/m.exec(raw)?.[1] || '').trim();
  } else if (deferredHead) {
    format = 'deferred';
    status = deferredHead[1].trim();
    title = deferredHead[2].trim();
    if (deferredHead[3]) date = deferredHead[3].trim();
    why = (/^-\s+\*\*Why:\*\*\s*(.+)$/m.exec(raw)?.[1] || '').trim();
    alternative = (/^-\s+\*\*Chosen alternative:\*\*\s*(.+)$/m.exec(raw)?.[1] || '').trim();
    revisitTrigger = (/^-\s+\*\*Revisit trigger:\*\*\s*(.+)$/m.exec(raw)?.[1] || '').trim();
  }

  return {
    id: `decision-${slug}`.slice(0, 64),
    slug,
    date,
    format,
    title,
    status,
    markdown: raw,
    fileName: cleanFile,
    savedFileName: cleanFile,
    raw: { why, alternative, revisitTrigger },
  };
}

/**
 * Append a captured rule cleanly under `## Decisions & Rules` in `AGENTS.md`.
 * Returns `{ content, alreadyPresent }`.
 */
export function appendRuleToAgentsMarkdown(existingContent: string, ruleMarkdown: string): AppendRuleResult {
  const existing = String(existingContent || '');
  const cleanRule = String(ruleMarkdown || '').trim();
  if (!cleanRule) return { content: existing, alreadyPresent: true };
  if (existing.includes(cleanRule)) {
    return { content: existing, alreadyPresent: true };
  }

  const heading = '## Decisions & Rules';
  if (!existing.trim()) {
    return {
      content: `# AGENTS.md\n\n${heading}\n\n${cleanRule}\n`,
      alreadyPresent: false,
    };
  }

  const headingRe = /^##\s+Decisions & Rules\s*$/m;
  const match = headingRe.exec(existing);
  if (!match) {
    const sep = existing.endsWith('\n\n') ? '' : (existing.endsWith('\n') ? '\n' : '\n\n');
    return {
      content: `${existing}${sep}${heading}\n\n${cleanRule}\n`,
      alreadyPresent: false,
    };
  }

  // Insert right before the next `## ` section (or at EOF).
  const afterHeadingIdx = match.index + match[0].length;
  const rest = existing.slice(afterHeadingIdx);
  const nextSection = /\r?\n##\s+/.exec(rest);
  if (!nextSection) {
    const sep = existing.endsWith('\n\n') ? '' : (existing.endsWith('\n') ? '\n' : '\n\n');
    return {
      content: `${existing}${sep}${cleanRule}\n`,
      alreadyPresent: false,
    };
  }

  const insertPos = afterHeadingIdx + nextSection.index;
  const before = existing.slice(0, insertPos).replace(/\s+$/, '');
  const after = existing.slice(insertPos).replace(/^\r?\n+/, '');
  return {
    content: `${before}\n\n${cleanRule}\n\n${after}`,
    alreadyPresent: false,
  };
}
