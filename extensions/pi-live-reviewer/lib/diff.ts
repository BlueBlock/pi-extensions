/**
 * Pure diff collection, filtering, untracked-file synthesis, and byte capping
 * helpers for pi-live-reviewer.
 */

import * as crypto from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const DEFAULT_MAX_DIFF_BYTES = 64 * 1024;
export const DEFAULT_MAX_FILE_BYTES = 16 * 1024;
export const DEFAULT_MAX_UNTRACKED_FILES = 12;
export const VALID_REVIEW_SCOPES = Object.freeze(['working', 'staged', 'branch'] as const);
export type ReviewScope = (typeof VALID_REVIEW_SCOPES)[number];

export interface PorcelainStatus {
  modified: string[];
  untracked: string[];
}

export interface DiffFileSection {
  file: string;
  oldFile: string;
  text: string;
}

export interface NarrowDiffOptions {
  diffText?: string;
  previousFileHashes?: Map<string, string> | null;
}

export interface NarrowDiffResult {
  diffText: string;
  narrowed: boolean;
  changedFiles: string[];
  unchangedFiles: string[];
  nextFileHashes: Map<string, string>;
}

export interface ExtractDiffHunkOptions {
  contextLines?: number;
  maxChars?: number;
}

export interface DetectBaseBranchOptions {
  currentBranch?: string;
  explicitBase?: string;
}

export interface ExtraDiffSection {
  file: string;
  oldFile?: string;
  text: string;
}

export interface CapDiffOptions {
  unifiedDiff?: string;
  extraSections?: readonly ExtraDiffSection[];
  preSkippedFiles?: readonly string[];
  focusFiles?: readonly string[];
  maxBytes?: number;
  maxFileBytes?: number;
}

export interface CappedDiffResult {
  diffText: string;
  diffHash: string;
  includedFiles: string[];
  skippedFiles: string[];
  truncated: boolean;
  byteLength: number;
  totalRawBytes: number;
}

export interface CollectWorkspaceDiffOptions {
  cwd?: string;
  touchedFiles?: readonly string[];
  scope?: ReviewScope | string;
  baseBranch?: string;
  maxBytes?: number;
  maxFileBytes?: number;
}

export interface WorkspaceDiffResult extends CappedDiffResult {
  isGitRepo: boolean;
  branch: string;
  baseRef: string;
  scope: ReviewScope;
  gitRoot: string;
}

export function normalizeReviewScope(scope: unknown): ReviewScope {
  const clean = String(scope || '').trim().toLowerCase();
  return (VALID_REVIEW_SCOPES as readonly string[]).includes(clean)
    ? (clean as ReviewScope)
    : 'working';
}

const SKIPPED_DIFF_BASENAMES = new Set([
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'bun.lock',
  'bun.lockb',
  'cargo.lock',
  'composer.lock',
  'gemfile.lock',
  'poetry.lock',
  'uv.lock',
]);

const SKIPPED_DIFF_EXTENSIONS = new Set([
  '.min.js',
  '.min.css',
  '.map',
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.ico',
  '.pdf',
  '.zip',
  '.tar',
  '.gz',
  '.exe',
  '.dll',
  '.so',
  '.dylib',
  '.wasm',
]);

const SENSITIVE_DIFF_BASENAMES = new Set([
  '.env',
  '.envrc',
  '.npmrc',
  '.netrc',
  '.pypirc',
  '.htpasswd',
  '.dockercfg',
  'credentials.json',
  'service-account.json',
  'service_account.json',
  'id_rsa',
  'id_ed25519',
  'id_ecdsa',
  'id_dsa',
]);

const SAFE_TEMPLATE_SUFFIXES = [
  '.example',
  '.sample',
  '.template',
  '.dist',
];

const SENSITIVE_DIFF_EXTENSIONS = new Set([
  '.pem',
  '.key',
  '.p12',
  '.pfx',
  '.jks',
  '.keystore',
  '.kdbx',
  '.ppk',
]);

export function normalizeRepoPath(rawPath: unknown, cwd = ''): string {
  const value = String(rawPath || '').trim();
  if (!value) return '';
  let rel = value;
  if (cwd && path.isAbsolute(value)) {
    const computed = path.relative(cwd, value);
    if (computed && !computed.startsWith('..') && !path.isAbsolute(computed)) {
      rel = computed;
    }
  }
  return rel.replace(/\\/g, '/').replace(/^\.\//, '');
}

export function isSensitiveDiffPath(repoPath: unknown): boolean {
  const norm = normalizeRepoPath(repoPath).toLowerCase();
  if (!norm) return false;
  const base = norm.slice(norm.lastIndexOf('/') + 1);
  if (SENSITIVE_DIFF_BASENAMES.has(base)) return true;
  if (base.startsWith('.env.')) {
    if (SAFE_TEMPLATE_SUFFIXES.some((s) => base.endsWith(s))) return false;
    return true;
  }
  if (base.startsWith('secrets.')) {
    if (SAFE_TEMPLATE_SUFFIXES.some((s) => base.endsWith(s))) return false;
    return true;
  }
  if (/^id_(?:rsa|ed25519|ecdsa|dsa)(?:[-_.].+)?$/.test(base) && !base.endsWith('.pub')) {
    return true;
  }
  for (const ext of SENSITIVE_DIFF_EXTENSIONS) {
    if (base.endsWith(ext)) return true;
  }
  return false;
}

export function isNoisyDiffPath(repoPath: unknown): boolean {
  const norm = normalizeRepoPath(repoPath).toLowerCase();
  if (!norm) return false;
  const base = norm.slice(norm.lastIndexOf('/') + 1);
  if (SKIPPED_DIFF_BASENAMES.has(base)) return true;
  for (const ext of SKIPPED_DIFF_EXTENSIONS) {
    if (base.endsWith(ext)) return true;
  }
  return false;
}

export function hashText(text: unknown): string {
  return crypto.createHash('sha256').update(String(text || ''), 'utf8').digest('hex').slice(0, 16);
}

/**
 * Parse `git status --porcelain=v1 -z` output into tracked-dirty and untracked paths.
 */
export function parsePorcelainZ(stdout: unknown): PorcelainStatus {
  const entries = String(stdout || '').split('\0');
  const modified: string[] = [];
  const untracked: string[] = [];

  for (let i = 0; i < entries.length; i += 1) {
    const rec = entries[i];
    if (!rec || rec.length < 4) continue;
    const xy = rec.slice(0, 2);
    const filePath = rec.slice(3);
    if (xy === '??') {
      untracked.push(normalizeRepoPath(filePath));
    } else {
      modified.push(normalizeRepoPath(filePath));
      // Rename/copy records in -z emit a second NUL-terminated original path.
      if (xy.includes('R') || xy.includes('C')) {
        i += 1;
      }
    }
  }
  return { modified, untracked };
}

/**
 * Split a unified `git diff` into per-file sections so lockfiles/minified files
 * can be skipped cleanly and each file can be bounded independently.
 */
export function splitUnifiedDiffByFile(diffText: unknown): DiffFileSection[] {
  const raw = String(diffText || '');
  if (!raw.trim()) return [];
  const sections: Array<{ file: string; oldFile: string; lines: string[] }> = [];
  const lines = raw.split(/\r?\n/);
  let current: { file: string; oldFile: string; lines: string[] } | null = null;

  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      if (current) sections.push(current);
      const quoted = /^diff --git "a\/((?:[^"\\]|\\.)+)" "b\/((?:[^"\\]|\\.)+)"$/.exec(line);
      const plain = !quoted ? /^diff --git a\/(.+?) b\/(.+)$/.exec(line) : null;
      const oldPath = normalizeRepoPath(quoted ? quoted[1] : (plain ? plain[1] : ''));
      const filePath = normalizeRepoPath(quoted ? quoted[2] : (plain ? plain[2] : line.slice('diff --git '.length)));
      current = { file: filePath, oldFile: oldPath, lines: [line] };
    } else if (current) {
      current.lines.push(line);
    } else if (line.trim()) {
      current = { file: '(diff)', oldFile: '', lines: [line] };
    }
  }
  if (current) sections.push(current);

  return sections.map((s) => ({
    file: s.file,
    oldFile: s.oldFile || '',
    text: s.lines.join('\n'),
  }));
}

const DIFF_FOOTER_RE = /\n\n(?:# Omitted\/Skipped Files\n[\s\S]*|\.\.\. \[diff capped:[^\n]*\])$/;

function splitDiffSummaryFooter(diffText: unknown): { body: string; footer: string } {
  const raw = String(diffText || '');
  const match = DIFF_FOOTER_RE.exec(raw);
  if (!match) return { body: raw, footer: '' };
  return {
    body: raw.slice(0, match.index),
    footer: match[0].trim(),
  };
}

/**
 * Compute per-file SHA-256 hashes for a unified diff payload.
 */
export function computePerFileDiffHashes(diffText: unknown): Map<string, string> {
  const { body } = splitDiffSummaryFooter(diffText);
  const map = new Map<string, string>();
  for (const sec of splitUnifiedDiffByFile(body)) {
    if (!sec.file || sec.file === '(diff)') continue;
    map.set(sec.file, hashText(sec.text.trimEnd()));
  }
  return map;
}

/**
 * Narrow an automatic follow-up working diff to only files whose diff changed
 * since the previous completed review, preserving unchanged files in metadata
 * so callers never falsely mark unchanged-file findings as resolved.
 */
export function narrowDiffToChangedFiles({
  diffText = '',
  previousFileHashes = null,
}: NarrowDiffOptions = {}): NarrowDiffResult {
  const { body, footer } = splitDiffSummaryFooter(diffText);
  const sections = splitUnifiedDiffByFile(body);
  const nextFileHashes = new Map<string, string>();
  for (const sec of sections) {
    if (sec.file && sec.file !== '(diff)') {
      nextFileHashes.set(sec.file, hashText(sec.text.trimEnd()));
    }
  }

  if (!(previousFileHashes instanceof Map) || previousFileHashes.size === 0 || sections.length <= 1) {
    return {
      diffText: String(diffText || ''),
      narrowed: false,
      changedFiles: sections.map((s) => s.file).filter((f) => f && f !== '(diff)'),
      unchangedFiles: [],
      nextFileHashes,
    };
  }

  const changedSections: string[] = [];
  const changedFiles: string[] = [];
  const unchangedFiles: string[] = [];

  for (const sec of sections) {
    if (!sec.file || sec.file === '(diff)') {
      changedSections.push(sec.text);
      continue;
    }
    const prevHash = previousFileHashes.get(sec.file);
    const curHash = nextFileHashes.get(sec.file);
    if (prevHash && prevHash === curHash) {
      unchangedFiles.push(sec.file);
    } else {
      changedSections.push(sec.text);
      changedFiles.push(sec.file);
    }
  }

  if (unchangedFiles.length === 0 || changedFiles.length === 0) {
    return {
      diffText: String(diffText || ''),
      narrowed: false,
      changedFiles: sections.map((s) => s.file).filter((f) => f && f !== '(diff)'),
      unchangedFiles: [],
      nextFileHashes,
    };
  }

  const narrowedBody = changedSections.join('\n\n').trim();
  const narrowedText = footer ? `${narrowedBody}\n\n${footer}` : narrowedBody;
  return {
    diffText: narrowedText,
    narrowed: true,
    changedFiles,
    unchangedFiles,
    nextFileHashes,
  };
}

/**
 * Synthesize a unified-diff section for a new untracked text file.
 */
export function synthesizeNewFileDiff(
  repoPath: unknown,
  content: unknown,
  maxBytes = DEFAULT_MAX_FILE_BYTES,
): string {
  const norm = normalizeRepoPath(repoPath);
  const raw = String(content ?? '');
  if (raw.includes('\0')) {
    return `diff --git a/${norm} b/${norm}\nnew file (binary omitted)`;
  }
  let body = raw;
  let truncated = false;
  if (Buffer.byteLength(body, 'utf8') > maxBytes) {
    body = sliceUtf8Bytes(body, maxBytes);
    truncated = true;
  }
  const lines = body.split(/\r?\n/);
  const out = [
    `diff --git a/${norm} b/${norm}`,
    'new file',
    '--- /dev/null',
    `+++ b/${norm}`,
    `@@ -0,0 +1,${lines.length} @@`,
    ...lines.map((l) => `+${l}`),
  ];
  if (truncated) {
    out.push(`+... [new file truncated at ${maxBytes} bytes]`);
  }
  return out.join('\n');
}

export function sliceUtf8Bytes(text: unknown, maxBytes: number): string {
  const str = String(text ?? '');
  if (maxBytes <= 0) return '';
  if (Buffer.byteLength(str, 'utf8') <= maxBytes) return str;
  const buf = Buffer.from(str, 'utf8');
  let end = Math.min(buf.length, maxBytes);
  // Walk back to avoid splitting a multi-byte UTF-8 sequence.
  while (end > 0 && (buf[end] & 0xc0) === 0x80) {
    end -= 1;
  }
  return buf.subarray(0, end).toString('utf8');
}

interface RawHunk {
  header: string;
  newStart: number;
  entries: string[];
}

interface AnnotatedHunkRow {
  text: string;
  newLine: number;
}

interface AnnotatedHunk {
  header: string;
  rows: AnnotatedHunkRow[];
}

/**
 * Extract a concise 5–11 line unified-diff hunk snippet around `targetLine` for
 * a finding's detail view. Returns '' when no matching file section exists.
 */
export function extractDiffHunk(
  diffText: string,
  filePath: string,
  targetLine: number | null = null,
  { contextLines = 4, maxChars = 900 }: ExtractDiffHunkOptions = {},
): string {
  const wanted = normalizeRepoPath(filePath).toLowerCase();
  if (!wanted || !diffText) return '';
  const sections = splitUnifiedDiffByFile(diffText);
  const section = sections.find((s) => s.file.toLowerCase() === wanted)
    || sections.find((s) => s.file.toLowerCase().endsWith(`/${wanted}`) || wanted.endsWith(`/${s.file.toLowerCase()}`));
  if (!section) return '';

  const lines = section.text.split(/\r?\n/);
  const hunks: RawHunk[] = [];
  let current: RawHunk | null = null;

  for (const line of lines) {
    const hdr = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (hdr) {
      if (current) hunks.push(current);
      current = {
        header: line,
        newStart: Number(hdr[3]) || 1,
        entries: [],
      };
      continue;
    }
    if (!current) continue;
    if (line.startsWith('\\ No newline')) continue;
    current.entries.push(line);
  }
  if (current) hunks.push(current);
  if (hunks.length === 0) return '';

  // Annotate each hunk entry with its approximate new-file line number.
  const annotatedHunks: AnnotatedHunk[] = hunks.map((h) => {
    let curNew = h.newStart;
    const rows: AnnotatedHunkRow[] = h.entries.map((text) => {
      let newLine: number;
      if (text.startsWith('+')) {
        newLine = curNew;
        curNew += 1;
      } else if (text.startsWith('-')) {
        newLine = curNew;
      } else {
        newLine = curNew;
        curNew += 1;
      }
      return { text, newLine };
    });
    return { header: h.header, rows };
  });

  let pickedHunk = annotatedHunks[0];
  let centerIdx = 0;

  if (typeof targetLine === 'number' && Number.isInteger(targetLine) && targetLine > 0) {
    let bestDist = Infinity;
    for (const h of annotatedHunks) {
      for (let i = 0; i < h.rows.length; i += 1) {
        const dist = Math.abs(h.rows[i].newLine - targetLine);
        if (dist < bestDist) {
          bestDist = dist;
          pickedHunk = h;
          centerIdx = i;
        }
      }
    }
  } else {
    const firstAdded = pickedHunk.rows.findIndex((r) => r.text.startsWith('+') || r.text.startsWith('-'));
    centerIdx = firstAdded >= 0 ? firstAdded : 0;
  }

  const startIdx = Math.max(0, centerIdx - contextLines);
  const endIdx = Math.min(pickedHunk.rows.length, centerIdx + contextLines + 2);
  const snippetLines = [
    pickedHunk.header,
    ...pickedHunk.rows.slice(startIdx, endIdx).map((r) => r.text),
  ];
  const joined = snippetLines.join('\n');
  return joined.length > maxChars ? `${joined.slice(0, maxChars)}\n…` : joined;
}

/**
 * Auto-detect a repository's default base branch ref (`origin/HEAD`, `origin/main`,
 * `origin/master`, `main`, or `master`) for Pre-PR branch diffs.
 */
export async function detectBaseBranch(
  gitRoot: string,
  { currentBranch = '', explicitBase = '' }: DetectBaseBranchOptions = {},
): Promise<string> {
  const tryRef = async (ref: string): Promise<string> => {
    const clean = String(ref || '').trim();
    if (!clean) return '';
    try {
      await execGit(gitRoot, ['rev-parse', '--verify', '--quiet', clean]);
      return clean;
    } catch {
      return '';
    }
  };

  if (explicitBase) {
    const resolved = await tryRef(explicitBase);
    if (resolved) return resolved;
  }

  try {
    const { stdout } = await execGit(gitRoot, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD']);
    const sym = stdout.trim();
    if (sym && sym !== currentBranch) {
      const resolved = await tryRef(sym);
      if (resolved) return resolved;
    }
  } catch {
    // origin/HEAD may not be configured.
  }

  const candidates = ['origin/main', 'origin/master', 'main', 'master'];
  for (const cand of candidates) {
    if (cand === currentBranch) continue;
    const resolved = await tryRef(cand);
    if (resolved) return resolved;
  }

  return '';
}

/**
 * Build a strictly bounded diff payload suitable for a local LLM code reviewer.
 * Filters noisy lockfiles/binaries into a skipped list, bounds per-file sections,
 * and caps the combined UTF-8 payload at `maxBytes`.
 */
export function capDiffForReview({
  unifiedDiff = '',
  extraSections = [],
  preSkippedFiles = [],
  focusFiles = [],
  maxBytes = DEFAULT_MAX_DIFF_BYTES,
  maxFileBytes = DEFAULT_MAX_FILE_BYTES,
}: CapDiffOptions = {}): CappedDiffResult {
  const focusSet = new Set(focusFiles.map((f) => normalizeRepoPath(f)).filter(Boolean));
  const rawSections: DiffFileSection[] = [
    ...splitUnifiedDiffByFile(unifiedDiff),
    ...extraSections.map((s) => ({
      file: normalizeRepoPath(s.file),
      oldFile: s.oldFile ? normalizeRepoPath(s.oldFile) : '',
      text: String(s.text || ''),
    })),
  ];

  // Prioritize files touched in the current session/turn first.
  const ordered = [...rawSections].sort((a, b) => {
    const aFocus = focusSet.has(a.file) ? 0 : 1;
    const bFocus = focusSet.has(b.file) ? 0 : 1;
    return aFocus - bFocus;
  });

  const includedFiles: string[] = [];
  const skippedFiles: string[] = [];
  const seenSkipped = new Set<string>();
  const recordSkipped = (entry: string): void => {
    if (!entry || seenSkipped.has(entry)) return;
    seenSkipped.add(entry);
    skippedFiles.push(entry);
  };
  for (const pre of Array.isArray(preSkippedFiles) ? preSkippedFiles : []) {
    recordSkipped(String(pre || '').trim());
  }

  const keptChunks: string[] = [];
  let totalRawBytes = 0;
  let usedBytes = 0;
  let truncated = false;

  for (const sec of ordered) {
    const secBytes = Buffer.byteLength(sec.text, 'utf8');
    totalRawBytes += secBytes;

    if (isSensitiveDiffPath(sec.file) || (sec.oldFile && isSensitiveDiffPath(sec.oldFile))) {
      recordSkipped(`${sec.file} (skipped sensitive file)`);
      continue;
    }

    if (isNoisyDiffPath(sec.file)) {
      recordSkipped(`${sec.file} (skipped lock/minified/binary)`);
      continue;
    }

    let chunk = sec.text;
    if (secBytes > maxFileBytes) {
      chunk = `${sliceUtf8Bytes(chunk, maxFileBytes)}\n... [${sec.file} truncated at ${maxFileBytes} bytes]`;
      truncated = true;
    }

    const chunkBytes = Buffer.byteLength(chunk, 'utf8');
    const separatorBytes = keptChunks.length > 0 ? 2 : 0;
    if (usedBytes + separatorBytes + chunkBytes > maxBytes) {
      const remaining = maxBytes - usedBytes - separatorBytes - 80;
      if (remaining > 256) {
        keptChunks.push(`${sliceUtf8Bytes(chunk, remaining)}\n... [diff budget reached]`);
        includedFiles.push(sec.file);
        usedBytes = maxBytes;
      } else {
        recordSkipped(`${sec.file} (omitted: diff budget reached)`);
      }
      truncated = true;
      continue;
    }

    keptChunks.push(chunk);
    includedFiles.push(sec.file);
    usedBytes += separatorBytes + chunkBytes;
  }

  let text = keptChunks.join('\n\n').trim();
  if (skippedFiles.length > 0) {
    const shownSkipped = skippedFiles.slice(0, 30);
    const extraCount = skippedFiles.length - shownSkipped.length;
    const skippedList = shownSkipped.map((s) => `- ${s}`).join('\n')
      + (extraCount > 0 ? `\n- … and ${extraCount} more omitted file(s)` : '');
    text = `${text}${text ? '\n\n' : ''}# Omitted/Skipped Files\n${skippedList}`;
  }
  if (truncated) {
    text = `${text}\n\n... [diff capped: ${Buffer.byteLength(text, 'utf8')} / ${totalRawBytes} bytes shown]`;
  }

  return {
    diffText: text,
    diffHash: text ? hashText(text) : '',
    includedFiles,
    skippedFiles,
    truncated,
    byteLength: Buffer.byteLength(text, 'utf8'),
    totalRawBytes,
  };
}

async function execGit(
  cwd: string,
  args: readonly string[],
  timeout = 8000,
): Promise<{ stdout: string; stderr: string }> {
  return execFileAsync('git', args, {
    cwd,
    timeout,
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
    encoding: 'utf8',
  });
}

/**
 * Collect the bounded diff for a workspace directory across scopes:
 * - `working` (default): `git diff HEAD` + untracked files (`-uall`)
 * - `staged`: `git diff --cached`
 * - `branch`: `git diff <baseRef>...HEAD` (auto-detecting `origin/HEAD`, `main`, or `master`)
 */
export async function collectWorkspaceDiff({
  cwd,
  touchedFiles = [],
  scope = 'working',
  baseBranch = '',
  maxBytes = DEFAULT_MAX_DIFF_BYTES,
  maxFileBytes = DEFAULT_MAX_FILE_BYTES,
}: CollectWorkspaceDiffOptions = {}): Promise<WorkspaceDiffResult> {
  const effectiveScope = normalizeReviewScope(scope);
  const workDir = cwd || process.cwd();
  const canonicalWorkDir = await fs.realpath(workDir).catch(() => workDir);
  const focusFiles = [...new Set(touchedFiles.map((f) => normalizeRepoPath(f, canonicalWorkDir)).filter(Boolean))];

  let isGitRepo = false;
  let gitRoot = canonicalWorkDir;
  let branch = '';
  try {
    const { stdout } = await execGit(canonicalWorkDir, ['rev-parse', '--show-toplevel']);
    const rawGitRoot = stdout.trim() || canonicalWorkDir;
    gitRoot = await fs.realpath(rawGitRoot).catch(() => rawGitRoot);
    isGitRepo = true;
    try {
      const br = await execGit(gitRoot, ['branch', '--show-current']);
      branch = br.stdout.trim();
    } catch {
      branch = '';
    }
  } catch {
    isGitRepo = false;
  }

  if (!isGitRepo) {
    if (effectiveScope !== 'working') {
      const capped = capDiffForReview({ maxBytes, maxFileBytes });
      return { ...capped, isGitRepo: false, branch: '', baseRef: '', scope: effectiveScope, gitRoot: canonicalWorkDir };
    }
    const extraSections: ExtraDiffSection[] = [];
    const preSkippedFiles: string[] = [];
    for (const rel of focusFiles) {
      if (isSensitiveDiffPath(rel)) {
        preSkippedFiles.push(`${rel} (skipped sensitive file)`);
        continue;
      }
      if (isNoisyDiffPath(rel)) continue;
      if (extraSections.length >= DEFAULT_MAX_UNTRACKED_FILES) continue;
      try {
        const abs = path.resolve(canonicalWorkDir, rel);
        const content = await fs.readFile(abs, 'utf8');
        extraSections.push({
          file: rel,
          text: synthesizeNewFileDiff(rel, content, maxFileBytes),
        });
      } catch {
        // Ignore deleted or unreadable files.
      }
    }
    const capped = capDiffForReview({
      extraSections,
      preSkippedFiles,
      focusFiles,
      maxBytes,
      maxFileBytes,
    });
    return { ...capped, isGitRepo: false, branch: '', baseRef: '', scope: effectiveScope, gitRoot: canonicalWorkDir };
  }

  // Normalize touched files relative to canonical gitRoot so Windows 8.3 short
  // paths, macOS /var symlinks, and subdirectory cwds match git paths reliably.
  const resolvedFocus = await Promise.all(
    touchedFiles.map(async (f) => {
      const raw = String(f || '').trim();
      if (!raw) return '';
      const abs = path.isAbsolute(raw)
        ? await fs.realpath(raw).catch(() => raw)
        : path.resolve(canonicalWorkDir, raw);
      return normalizeRepoPath(abs, gitRoot);
    }),
  );
  const gitFocusFiles = [...new Set(resolvedFocus.filter(Boolean))];
  const focusSet = new Set(gitFocusFiles);

  if (effectiveScope === 'staged') {
    let unifiedDiff = '';
    try {
      const { stdout } = await execGit(gitRoot, ['diff', '--cached', '--no-color', '--unified=3']);
      unifiedDiff = stdout || '';
    } catch {
      unifiedDiff = '';
    }
    const capped = capDiffForReview({
      unifiedDiff,
      focusFiles: gitFocusFiles,
      maxBytes,
      maxFileBytes,
    });
    return { ...capped, isGitRepo: true, branch, baseRef: '', scope: effectiveScope, gitRoot };
  }

  if (effectiveScope === 'branch') {
    const baseRef = await detectBaseBranch(gitRoot, { currentBranch: branch, explicitBase: baseBranch });
    let unifiedDiff = '';
    if (baseRef) {
      try {
        const { stdout } = await execGit(gitRoot, ['diff', '--no-color', '--unified=3', `${baseRef}...HEAD`]);
        unifiedDiff = stdout || '';
      } catch {
        unifiedDiff = '';
      }
    }
    const capped = capDiffForReview({
      unifiedDiff,
      focusFiles: gitFocusFiles,
      maxBytes,
      maxFileBytes,
    });
    return { ...capped, isGitRepo: true, branch, baseRef, scope: effectiveScope, gitRoot };
  }

  let unifiedDiff = '';
  try {
    const { stdout } = await execGit(gitRoot, ['diff', 'HEAD', '--no-color', '--unified=3']);
    unifiedDiff = stdout || '';
  } catch {
    // Unborn branch (no HEAD commit yet): combine unstaged + staged diffs.
    try {
      const [unstaged, staged] = await Promise.all([
        execGit(gitRoot, ['diff', '--no-color', '--unified=3']).then((r) => r.stdout || '').catch(() => ''),
        execGit(gitRoot, ['diff', '--cached', '--no-color', '--unified=3']).then((r) => r.stdout || '').catch(() => ''),
      ]);
      unifiedDiff = [staged, unstaged].filter(Boolean).join('\n');
    } catch {
      unifiedDiff = '';
    }
  }

  const coveredFiles = new Set(splitUnifiedDiffByFile(unifiedDiff).map((s) => s.file));
  const extraSections: ExtraDiffSection[] = [];
  const preSkippedFiles: string[] = [];

  const tryAddUntrackedFile = async (rel: string): Promise<boolean> => {
    if (!rel || coveredFiles.has(rel)) return false;
    if (isSensitiveDiffPath(rel)) {
      preSkippedFiles.push(`${rel} (skipped sensitive file)`);
      coveredFiles.add(rel);
      return false;
    }
    if (isNoisyDiffPath(rel)) return false;
    const abs = path.resolve(gitRoot, rel);
    const relCheck = path.relative(gitRoot, abs);
    if (!relCheck || relCheck.startsWith('..') || path.isAbsolute(relCheck)) return false;
    try {
      const stat = await fs.stat(abs);
      if (!stat.isFile() || stat.size > 512 * 1024) return false;
      const buf = await fs.readFile(abs);
      if (buf.includes(0)) return false; // skip binary
      extraSections.push({
        file: rel,
        text: synthesizeNewFileDiff(rel, buf.toString('utf8'), maxFileBytes),
      });
      coveredFiles.add(rel);
      return true;
    } catch {
      return false;
    }
  };

  // Synthesize diffs for newly created untracked files (including files inside
  // brand-new untracked subdirectories via `-uall`, while honoring .gitignore).
  try {
    const { stdout } = await execGit(gitRoot, ['status', '--porcelain=v1', '-z', '-uall']);
    const { untracked } = parsePorcelainZ(stdout);
    const orderedUntracked = [...untracked].sort((a, b) => (focusSet.has(a) ? 0 : 1) - (focusSet.has(b) ? 0 : 1));
    for (const rel of orderedUntracked) {
      if (isSensitiveDiffPath(rel)) {
        await tryAddUntrackedFile(rel);
        continue;
      }
      if (extraSections.length >= DEFAULT_MAX_UNTRACKED_FILES) continue;
      await tryAddUntrackedFile(rel);
    }
  } catch {
    // Non-fatal if status fails; touched-file fallback below still runs.
  }

  // Safeguard: include any non-noisy, non-ignored untracked touched file still
  // missing from unifiedDiff / extraSections (e.g., if git status failed).
  for (const rel of gitFocusFiles) {
    if (coveredFiles.has(rel) || isNoisyDiffPath(rel)) continue;
    if (!isSensitiveDiffPath(rel) && extraSections.length >= DEFAULT_MAX_UNTRACKED_FILES) continue;
    try {
      const ignored = await execGit(gitRoot, ['check-ignore', '-q', '--', rel]).then(() => true).catch(() => false);
      if (ignored) continue;
      const tracked = await execGit(gitRoot, ['ls-files', '--error-unmatch', '--', rel]).then(() => true).catch(() => false);
      if (tracked) continue;
      await tryAddUntrackedFile(rel);
    } catch {
      // Ignore transient git check errors.
    }
  }

  const capped = capDiffForReview({
    unifiedDiff,
    extraSections,
    preSkippedFiles,
    focusFiles: gitFocusFiles,
    maxBytes,
    maxFileBytes,
  });
  return { ...capped, isGitRepo: true, branch, baseRef: '', scope: effectiveScope, gitRoot };
}
