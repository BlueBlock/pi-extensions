/**
 * Pure formatters for ADR, Deferred/Won't-Do, and AGENTS.md rule entries.
 */

export function slugify(value, fallback = 'decision') {
  const slug = String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return slug || fallback;
}

export function disambiguateSlug(baseSlug, existingSlugs) {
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
} = {}) {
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
