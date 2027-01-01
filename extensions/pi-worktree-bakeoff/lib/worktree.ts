/**
 * Git worktree isolation, dependency bootstrap junctions/symlinks, dirty-tree
 * snapshot commits (`git stash create`), diff capture, branch/patch apply,
 * orphan metadata sweep, and Windows-safe worktree removal for pi-worktree-bakeoff.
 */

import * as crypto from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { MAX_DIFF_BYTES_PER_SLOT, capUnifiedDiff, parseNumstat } from './bakeoff.ts';
import type { ContenderSlot, DiffFileStat } from './bakeoff.ts';

const execFileAsync = promisify(execFile);

export const BAKEOFF_TMP_NAMESPACE = 'pi-bakeoff';
export const DEFAULT_BOOTSTRAP_LINK_DIRS = Object.freeze(['node_modules', '.venv', 'venv'] as const);
export const META_FILE_SUFFIX = '.pi-bakeoff-meta.json';

export interface ExecGitOptions {
  timeout?: number;
  env?: NodeJS.ProcessEnv;
}

export interface ExecGitResult {
  stdout: string;
  stderr: string;
}

export interface EvaluateRepoReadinessOptions {
  isGitRepo?: boolean;
  hasHead?: boolean;
  dirtyCount?: number;
  untrackedCount?: number;
  allowDirty?: boolean;
}

export type RepoReadinessReason =
  | 'not_a_git_repo'
  | 'unborn_head'
  | 'dirty_working_tree'
  | 'dirty_confirmed'
  | 'clean';

export interface RepoReadinessResult {
  ready: boolean;
  needsConfirm: boolean;
  reason: RepoReadinessReason;
  message: string;
}

export interface BakeoffProjectConfig {
  setupCmd?: string;
  verifyCmd?: string;
  bootstrap?: 'link-deps' | 'none' | '';
  linkDirs?: string[];
}

export interface GitRepoInfo {
  isGitRepo: boolean;
  hasHead: boolean;
  repoRoot: string;
  baseCommit: string;
  baseBranch: string;
  dirtyCount: number;
  untrackedCount: number;
}

export interface DirtySnapshotResult {
  commitSha: string;
  usedSnapshot: boolean;
}

interface WorktreeMeta {
  pid: number;
  repoRoot: string;
  wtPath: string;
  linkedDeps: string[];
  createdAt: number;
}

export interface CreateTempWorktreeOptions {
  repoRoot: string;
  baseCommit: string;
  runId?: string;
  slot: ContenderSlot;
  tmpBase?: string;
}

export interface BootstrapWorktreeDepsOptions {
  repoRoot?: string;
  wtPath?: string;
  linkDirs?: readonly string[];
  tmpBase?: string;
}

export interface CaptureWorktreeDiffOptions {
  wtPath: string;
  baseCommit: string;
  linkedDeps?: readonly string[];
  maxDiffBytes?: number;
}

export interface CapturedWorktreeDiff {
  hasChanges: boolean;
  files: DiffFileStat[];
  insertions: number;
  deletions: number;
  text: string;
  truncated: boolean;
  byteLength: number;
}

export interface ApplyWinnerAsBranchOptions {
  repoRoot: string;
  wtPath: string;
  baseCommit: string;
  slug: string;
  slot: ContenderSlot;
  model: string;
  task: string;
  linkedDeps?: readonly string[];
}

export interface ApplyWinnerAsBranchResult {
  branchName: string;
  commitSha: string;
}

export interface ApplyWinnerAsPatchOptions {
  repoRoot: string;
  wtPath: string;
  baseCommit: string;
  linkedDeps?: readonly string[];
}

export interface ApplyWinnerAsPatchResult {
  patchBytes: number;
}

export interface RemoveWorktreeSafeOptions {
  tmpBase?: string;
  linkedDeps?: readonly string[];
  retryDelaysMs?: readonly number[];
}

export interface RemoveWorktreeSafeResult {
  removed: boolean;
  pruned: boolean;
}

export interface SweepOrphanWorktreesOptions {
  tmpBase?: string;
  isPidAlive?: (pid: unknown) => boolean;
}

export interface SweepOrphanWorktreesResult {
  sweptCount: number;
  sweptPaths: string[];
}

export function getBakeoffTempRoot(tmpBase = os.tmpdir()): string {
  return path.resolve(tmpBase, BAKEOFF_TMP_NAMESPACE);
}

/**
 * Defense-in-depth containment check: only paths strictly inside the dedicated
 * `os.tmpdir()/pi-bakeoff` root may ever be removed by bakeoff cleanup.
 */
export function isSafeBakeoffWorktreePath(targetPath: unknown, tmpBase = os.tmpdir()): boolean {
  if (!targetPath || typeof targetPath !== 'string') return false;
  const root = getBakeoffTempRoot(tmpBase);
  const resolved = path.resolve(targetPath);
  const rel = path.relative(root, resolved);
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
}

export function getWorktreeMetaPath(wtPath: string): string {
  return `${path.resolve(wtPath)}${META_FILE_SUFFIX}`;
}

function isSafeLinkDirName(name: unknown): boolean {
  const s = String(name || '').trim();
  if (!s || s === '.' || s === '..' || s === '.git') return false;
  if (s.includes('/') || s.includes('\\') || s.includes(':')) return false;
  return true;
}

export async function execGit(
  cwd: string,
  args: string[],
  { timeout = 15_000, env = process.env }: ExecGitOptions = {},
): Promise<ExecGitResult> {
  return execFileAsync('git', args, {
    cwd,
    env: { ...env },
    timeout,
    maxBuffer: 24 * 1024 * 1024,
    windowsHide: true,
    encoding: 'utf8',
  });
}

function execGitWithStdin(
  cwd: string,
  args: string[],
  stdinText: string,
  { timeout = 15_000 }: { timeout?: number } = {},
): Promise<ExecGitResult> {
  return new Promise((resolve, reject) => {
    const child = spawn('git', args, {
      cwd,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill(); } catch {}
      reject(new Error(`git ${args[0]} timed out`));
    }, timeout);
    if (typeof timer.unref === 'function') timer.unref();

    child.stdout.on('data', (c: Buffer) => { stdout += c.toString('utf8'); });
    child.stderr.on('data', (c: Buffer) => { stderr += c.toString('utf8'); });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error(stderr.trim() || `git ${args[0]} exited with code ${code}`));
    });

    child.stdin.on('error', () => {});
    child.stdin.end(stdinText, 'utf8');
  });
}

/**
 * Pure readiness decision for starting a worktree bakeoff.
 */
export function evaluateRepoReadiness({
  isGitRepo = false,
  hasHead = false,
  dirtyCount = 0,
  untrackedCount = 0,
  allowDirty = false,
}: EvaluateRepoReadinessOptions = {}): RepoReadinessResult {
  if (!isGitRepo) {
    return {
      ready: false,
      needsConfirm: false,
      reason: 'not_a_git_repo',
      message: 'Current workspace is not a git repository. Worktree bakeoff requires git.',
    };
  }
  if (!hasHead) {
    return {
      ready: false,
      needsConfirm: false,
      reason: 'unborn_head',
      message: 'Repository has no commits yet (unborn HEAD). Create an initial commit before starting a worktree bakeoff.',
    };
  }
  const totalDirty = Number(dirtyCount || 0) + Number(untrackedCount || 0);
  if (totalDirty > 0 && !allowDirty) {
    return {
      ready: false,
      needsConfirm: true,
      reason: 'dirty_working_tree',
      message: `Primary working tree has ${dirtyCount} modified and ${untrackedCount} untracked file(s). You can branch both worktrees from an anonymous snapshot of tracked uncommitted edits (git stash create) or from clean HEAD.`,
    };
  }
  return {
    ready: true,
    needsConfirm: false,
    reason: totalDirty > 0 ? 'dirty_confirmed' : 'clean',
    message: '',
  };
}

/**
 * Load optional repo-local `.pi/bakeoff.json` (`{ setupCmd, verifyCmd, bootstrap, linkDirs }`).
 */
export async function loadBakeoffProjectConfig(repoRoot: string): Promise<BakeoffProjectConfig> {
  if (!repoRoot) return {};
  try {
    const raw = await fs.readFile(path.join(repoRoot, '.pi', 'bakeoff.json'), 'utf8');
    const parsed = JSON.parse(raw) as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== 'object') return {};
    return {
      setupCmd: typeof parsed.setupCmd === 'string' ? parsed.setupCmd.trim().slice(0, 500) : '',
      verifyCmd: typeof parsed.verifyCmd === 'string' ? parsed.verifyCmd.trim().slice(0, 500) : '',
      bootstrap: parsed.bootstrap === 'link-deps' ? 'link-deps' : (parsed.bootstrap === 'none' ? 'none' : ''),
      linkDirs: Array.isArray(parsed.linkDirs)
        ? parsed.linkDirs.map((d: unknown) => String(d || '').trim()).filter(isSafeLinkDirName).slice(0, 8)
        : [],
    };
  } catch {
    return {};
  }
}

/**
 * Inspect git repo state without modifying anything.
 */
export async function inspectGitRepo(cwd: string): Promise<GitRepoInfo> {
  let repoRoot = '';
  try {
    const { stdout } = await execGit(cwd, ['rev-parse', '--show-toplevel']);
    repoRoot = stdout.trim();
  } catch {
    return {
      isGitRepo: false,
      hasHead: false,
      repoRoot: '',
      baseCommit: '',
      baseBranch: '',
      dirtyCount: 0,
      untrackedCount: 0,
    };
  }

  let baseCommit = '';
  let hasHead = false;
  try {
    const { stdout } = await execGit(repoRoot, ['rev-parse', '--verify', 'HEAD']);
    baseCommit = stdout.trim();
    hasHead = Boolean(baseCommit);
  } catch {
    hasHead = false;
  }

  let baseBranch = '';
  try {
    const { stdout } = await execGit(repoRoot, ['branch', '--show-current']);
    baseBranch = stdout.trim();
  } catch {
    baseBranch = '';
  }

  let dirtyCount = 0;
  let untrackedCount = 0;
  try {
    const { stdout } = await execGit(repoRoot, ['status', '--porcelain=v1', '-z']);
    const entries = stdout.split('\0');
    for (let i = 0; i < entries.length; i += 1) {
      const rec = entries[i];
      if (!rec || rec.length < 4) continue;
      const xy = rec.slice(0, 2);
      if (xy === '??') untrackedCount += 1;
      else {
        dirtyCount += 1;
        if (xy.includes('R') || xy.includes('C')) i += 1;
      }
    }
  } catch {
    // Non-fatal.
  }

  return {
    isGitRepo: true,
    hasHead,
    repoRoot,
    baseCommit,
    baseBranch,
    dirtyCount,
    untrackedCount,
  };
}

/**
 * Create an anonymous snapshot commit of tracked uncommitted changes using
 * `git stash create` without modifying the working tree or stash stack.
 * Returns `{ commitSha, usedSnapshot }` (`commitSha` is '' if no tracked edits exist).
 */
export async function createDirtySnapshotCommit(repoRoot: string): Promise<DirtySnapshotResult> {
  try {
    const { stdout } = await execGit(repoRoot, ['stash', 'create', 'pi-bakeoff-snapshot'], { timeout: 15_000 });
    const sha = stdout.trim();
    if (sha) return { commitSha: sha, usedSnapshot: true };
  } catch {
    // Fall back to HEAD when stash create fails or has nothing to snapshot.
  }
  return { commitSha: '', usedSnapshot: false };
}

async function writeWorktreeMeta(wtPath: string, meta: WorktreeMeta, tmpBase = os.tmpdir()): Promise<void> {
  const metaPath = getWorktreeMetaPath(wtPath);
  if (!isSafeBakeoffWorktreePath(metaPath, tmpBase)) return;
  try {
    await fs.writeFile(metaPath, `${JSON.stringify(meta, null, 2)}\n`, 'utf8');
  } catch {
    // Best-effort metadata for crash recovery.
  }
}

/**
 * Create an isolated detached temp worktree under `os.tmpdir()/pi-bakeoff/<runId>-<slot>`
 * and record orphan-sweep metadata beside it.
 */
export async function createTempWorktree({
  repoRoot,
  baseCommit,
  runId,
  slot,
  tmpBase = os.tmpdir(),
}: CreateTempWorktreeOptions): Promise<string> {
  const root = getBakeoffTempRoot(tmpBase);
  await fs.mkdir(root, { recursive: true });
  const safeRun = String(runId || crypto.randomBytes(4).toString('hex')).replace(/[^a-zA-Z0-9_-]/g, '');
  const safeSlot = slot === 'b' ? 'b' : 'a';
  const wtPath = path.join(root, `${safeRun}-${safeSlot}`);
  if (!isSafeBakeoffWorktreePath(wtPath, tmpBase)) {
    throw new Error(`Refusing unsafe worktree path: ${wtPath}`);
  }
  await execGit(repoRoot, ['worktree', 'add', '--detach', wtPath, baseCommit], { timeout: 30_000 });
  await writeWorktreeMeta(wtPath, {
    pid: process.pid,
    repoRoot,
    wtPath,
    linkedDeps: [],
    createdAt: Date.now(),
  }, tmpBase);
  return wtPath;
}

/**
 * Safely link existing top-level untracked dependency folders (such as
 * `node_modules` or `.venv`) from `repoRoot` into a temp worktree using
 * directory junctions on Windows (no admin needed) or symlinks on POSIX.
 * Updates orphan-sweep metadata so links are always unlinked before removal.
 */
export async function bootstrapWorktreeDeps({
  repoRoot,
  wtPath,
  linkDirs = DEFAULT_BOOTSTRAP_LINK_DIRS,
  tmpBase = os.tmpdir(),
}: BootstrapWorktreeDepsOptions = {}): Promise<string[]> {
  const linked: string[] = [];
  if (!repoRoot || !wtPath || !isSafeBakeoffWorktreePath(wtPath, tmpBase)) return linked;

  const dirs = (Array.isArray(linkDirs) && linkDirs.length > 0 ? linkDirs : DEFAULT_BOOTSTRAP_LINK_DIRS)
    .filter(isSafeLinkDirName);

  for (const name of dirs) {
    const src = path.join(repoRoot, name);
    const dest = path.join(wtPath, name);
    try {
      const srcStat = await fs.stat(src);
      if (!srcStat.isDirectory()) continue;
    } catch {
      continue; // Source dependency dir does not exist in primary repo.
    }

    // Never overwrite anything already present in the worktree.
    try {
      await fs.lstat(dest);
      continue;
    } catch {}

    // Never link a git-tracked directory.
    try {
      const { stdout } = await execGit(wtPath, ['ls-files', '--', name], { timeout: 5000 });
      if (stdout.trim()) continue;
    } catch {}

    try {
      await fs.symlink(src, dest, process.platform === 'win32' ? 'junction' : 'dir');
      linked.push(name);
    } catch {
      // Non-fatal; verifyCmd still runs with whatever is available.
    }
  }

  if (linked.length > 0) {
    await writeWorktreeMeta(wtPath, {
      pid: process.pid,
      repoRoot,
      wtPath,
      linkedDeps: linked,
      createdAt: Date.now(),
    }, tmpBase);
  }
  return linked;
}

/**
 * Unlink any bootstrapped dependency junctions/symlinks inside `wtPath`
 * BEFORE git worktree removal or recursive `fs.rm` so primary repo dependency
 * directories are NEVER traversed or deleted.
 */
export async function unlinkBootstrappedDeps(
  wtPath: string,
  linkedDeps: readonly string[] = [],
  { tmpBase = os.tmpdir() }: { tmpBase?: string } = {},
): Promise<string[]> {
  if (!wtPath || !isSafeBakeoffWorktreePath(wtPath, tmpBase)) return [];
  const names = [...new Set([
    ...(Array.isArray(linkedDeps) ? linkedDeps : []),
    ...DEFAULT_BOOTSTRAP_LINK_DIRS,
  ].filter(isSafeLinkDirName))];

  const unlinked: string[] = [];
  for (const name of names) {
    const dest = path.join(wtPath, name);
    try {
      const st = await fs.lstat(dest);
      if (!st.isSymbolicLink()) continue;
      try {
        await fs.unlink(dest);
      } catch {
        await fs.rmdir(dest);
      }
      unlinked.push(name);
    } catch {
      // Not present or already removed.
    }
  }
  return unlinked;
}

async function stageWorktreeExcludingLinks(wtPath: string, linkedDeps: readonly string[] = []): Promise<void> {
  const safeExcludes = (Array.isArray(linkedDeps) ? linkedDeps : []).filter(isSafeLinkDirName);
  const args = safeExcludes.length > 0
    ? ['add', '-A', '--', '.', ...safeExcludes.map((d) => `:!${d}`)]
    : ['add', '-A'];
  await execGit(wtPath, args, { timeout: 20_000 });
}

/**
 * Capture tracked + untracked changes inside a contender's temp worktree
 * without touching the primary repository or staging linked dependency dirs.
 */
export async function captureWorktreeDiff({
  wtPath,
  baseCommit,
  linkedDeps = [],
  maxDiffBytes = MAX_DIFF_BYTES_PER_SLOT,
}: CaptureWorktreeDiffOptions): Promise<CapturedWorktreeDiff> {
  await stageWorktreeExcludingLinks(wtPath, linkedDeps);
  const [{ stdout: numstatOut }, { stdout: diffOut }] = await Promise.all([
    execGit(wtPath, ['diff', '--cached', '--numstat', baseCommit], { timeout: 20_000 }),
    execGit(wtPath, ['diff', '--cached', '--no-color', '--unified=3', baseCommit], { timeout: 20_000 }),
  ]);

  const stats = parseNumstat(numstatOut);
  const capped = capUnifiedDiff(diffOut, maxDiffBytes);
  return {
    hasChanges: stats.files.length > 0 || capped.byteLength > 0,
    files: stats.files,
    insertions: stats.insertions,
    deletions: stats.deletions,
    text: capped.text,
    truncated: capped.truncated,
    byteLength: capped.byteLength,
  };
}

/**
 * Pick a non-colliding branch name `bakeoff/<slug>-<slot>` (appending `-2`, `-3` if taken).
 */
export async function resolveUniqueBakeoffBranch(
  repoRoot: string,
  slug: string,
  slot: ContenderSlot | string,
): Promise<string> {
  const base = `bakeoff/${slug}-${slot === 'b' ? 'b' : 'a'}`;
  for (let i = 1; i <= 50; i += 1) {
    const candidate = i === 1 ? base : `${base}-${i}`;
    try {
      await execGit(repoRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${candidate}`]);
    } catch {
      return candidate;
    }
  }
  return `${base}-${Date.now().toString(36)}`;
}

async function resolveCommitIdentityArgs(repoRoot: string): Promise<string[]> {
  let hasName = false;
  let hasEmail = false;
  try {
    const r = await execGit(repoRoot, ['config', '--get', 'user.name']);
    hasName = Boolean(r.stdout.trim());
  } catch {}
  try {
    const r = await execGit(repoRoot, ['config', '--get', 'user.email']);
    hasEmail = Boolean(r.stdout.trim());
  } catch {}

  const extra = ['-c', 'commit.gpgsign=false'];
  if (!hasName) extra.push('-c', 'user.name=Pi Bakeoff');
  if (!hasEmail) extra.push('-c', 'user.email=bakeoff@local.invalid');
  return extra;
}

/**
 * Commit all winner changes inside the isolated temp worktree and materialize a
 * named branch `bakeoff/<slug>-a|b` in the primary repository WITHOUT modifying
 * the primary working tree or current checked-out branch.
 */
export async function applyWinnerAsBranch({
  repoRoot,
  wtPath,
  baseCommit,
  slug,
  slot,
  model,
  task,
  linkedDeps = [],
}: ApplyWinnerAsBranchOptions): Promise<ApplyWinnerAsBranchResult> {
  await stageWorktreeExcludingLinks(wtPath, linkedDeps);
  const { stdout: diffVsBase } = await execGit(wtPath, ['diff', '--cached', '--name-only', baseCommit]);
  if (!diffVsBase.trim()) {
    throw new Error('Winner worktree has no changes to commit.');
  }

  const branchName = await resolveUniqueBakeoffBranch(repoRoot, slug, slot);
  const { stdout: stagedOnHead } = await execGit(wtPath, ['diff', '--cached', '--name-only', 'HEAD']);
  if (stagedOnHead.trim()) {
    const identityArgs = await resolveCommitIdentityArgs(repoRoot);
    const subject = `bakeoff(${slot}): ${String(task || 'changes').replace(/\s+/g, ' ').trim().slice(0, 64)}`;
    const body = `Generated by pi-worktree-bakeoff\nModel: ${model}\nBase: ${baseCommit}`;
    await execGit(wtPath, [...identityArgs, 'commit', '-m', subject, '-m', body], { timeout: 20_000 });
  }

  const { stdout: commitOut } = await execGit(wtPath, ['rev-parse', 'HEAD']);
  const commitSha = commitOut.trim();
  await execGit(repoRoot, ['branch', branchName, commitSha], { timeout: 15_000 });

  return { branchName, commitSha };
}

/**
 * Apply the winner's changes as a patch onto the primary working tree.
 * Always dry-runs `git apply --check` first so a conflict never leaves partial edits.
 */
export async function applyWinnerAsPatch({
  repoRoot,
  wtPath,
  baseCommit,
  linkedDeps = [],
}: ApplyWinnerAsPatchOptions): Promise<ApplyWinnerAsPatchResult> {
  await stageWorktreeExcludingLinks(wtPath, linkedDeps);
  const { stdout: patch } = await execGit(wtPath, ['diff', '--cached', '--binary', baseCommit], { timeout: 20_000 });
  if (!patch.trim()) {
    throw new Error('Winner worktree has no changes to apply.');
  }

  await execGitWithStdin(repoRoot, ['apply', '--check', '--whitespace=nowarn'], patch, { timeout: 20_000 });
  await execGitWithStdin(repoRoot, ['apply', '--whitespace=nowarn'], patch, { timeout: 20_000 });
  return { patchBytes: Buffer.byteLength(patch, 'utf8') };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    if (typeof t.unref === 'function') t.unref();
  });
}

/**
 * Guaranteed Windows-safe worktree removal with junction unlinking, retry
 * backoff, metadata cleanup, and prune fallback.
 * Never touches any path outside `os.tmpdir()/pi-bakeoff`.
 */
export async function removeWorktreeSafe(
  repoRoot: string,
  wtPath: string,
  {
    tmpBase = os.tmpdir(),
    linkedDeps = [],
    retryDelaysMs = [150, 400, 800],
  }: RemoveWorktreeSafeOptions = {},
): Promise<RemoveWorktreeSafeResult> {
  if (!wtPath) return { removed: true, pruned: false };
  if (!isSafeBakeoffWorktreePath(wtPath, tmpBase)) {
    throw new Error(`Refusing to remove non-bakeoff path: ${wtPath}`);
  }

  // Always unlink junctions/symlinks BEFORE removing the worktree directory!
  await unlinkBootstrappedDeps(wtPath, linkedDeps, { tmpBase });

  let removed = false;
  for (let attempt = 0; attempt <= retryDelaysMs.length; attempt += 1) {
    if (repoRoot) {
      try {
        await execGit(repoRoot, ['worktree', 'remove', '--force', wtPath], { timeout: 15_000 });
        removed = true;
        break;
      } catch {
        // Fall through to rm fallback check.
      }
    }
    try {
      await fs.rm(wtPath, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      removed = true;
      break;
    } catch {
      if (attempt < retryDelaysMs.length) {
        await delay(retryDelaysMs[attempt]);
      }
    }
  }

  const metaPath = getWorktreeMetaPath(wtPath);
  if (isSafeBakeoffWorktreePath(metaPath, tmpBase)) {
    await fs.rm(metaPath, { force: true }).catch(() => {});
  }

  let pruned = false;
  if (repoRoot) {
    try {
      await execGit(repoRoot, ['worktree', 'prune'], { timeout: 10_000 });
      pruned = true;
    } catch {
      pruned = false;
    }
  }

  return { removed, pruned };
}

export function defaultIsPidAlive(pid: unknown): boolean {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) return false;
  if (num === process.pid) return true;
  try {
    process.kill(num, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException | null | undefined)?.code === 'EPERM';
  }
}

/**
 * Sweep dead-PID orphan bakeoff worktrees from `os.tmpdir()/pi-bakeoff`.
 */
export async function sweepOrphanWorktrees({
  tmpBase = os.tmpdir(),
  isPidAlive = defaultIsPidAlive,
}: SweepOrphanWorktreesOptions = {}): Promise<SweepOrphanWorktreesResult> {
  const root = getBakeoffTempRoot(tmpBase);
  let entries: string[] = [];
  try {
    entries = await fs.readdir(root);
  } catch {
    return { sweptCount: 0, sweptPaths: [] };
  }

  const sweptPaths: string[] = [];
  for (const name of entries) {
    if (!name.endsWith(META_FILE_SUFFIX)) continue;
    const metaPath = path.join(root, name);
    if (!isSafeBakeoffWorktreePath(metaPath, tmpBase)) continue;
    try {
      const raw = await fs.readFile(metaPath, 'utf8');
      const meta = JSON.parse(raw) as Record<string, unknown> | null;
      if (!meta || typeof meta !== 'object') continue;
      if (isPidAlive(meta.pid)) continue;
      const targetWt = String(meta.wtPath || '').trim();
      if (targetWt && isSafeBakeoffWorktreePath(targetWt, tmpBase)) {
        const linkedDeps = Array.isArray(meta.linkedDeps)
          ? meta.linkedDeps.map((d: unknown) => String(d))
          : [];
        await removeWorktreeSafe(typeof meta.repoRoot === 'string' ? meta.repoRoot : '', targetWt, {
          tmpBase,
          linkedDeps,
        });
        sweptPaths.push(targetWt);
      } else {
        await fs.rm(metaPath, { force: true }).catch(() => {});
      }
    } catch {
      // Ignore corrupt or concurrently removed meta files.
    }
  }

  return { sweptCount: sweptPaths.length, sweptPaths };
}
