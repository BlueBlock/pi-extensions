/**
 * Git worktree isolation, dirty-repo readiness guard, diff capture, branch/patch
 * apply, and Windows-safe worktree removal for pi-worktree-bakeoff.
 */

import * as crypto from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { MAX_DIFF_BYTES_PER_SLOT, capUnifiedDiff, parseNumstat } from './bakeoff.js';

const execFileAsync = promisify(execFile);

export const BAKEOFF_TMP_NAMESPACE = 'pi-bakeoff';

export function getBakeoffTempRoot(tmpBase = os.tmpdir()) {
  return path.resolve(tmpBase, BAKEOFF_TMP_NAMESPACE);
}

/**
 * Defense-in-depth containment check: only paths strictly inside the dedicated
 * `os.tmpdir()/pi-bakeoff` root may ever be removed by bakeoff cleanup.
 */
export function isSafeBakeoffWorktreePath(targetPath, tmpBase = os.tmpdir()) {
  if (!targetPath || typeof targetPath !== 'string') return false;
  const root = getBakeoffTempRoot(tmpBase);
  const resolved = path.resolve(targetPath);
  const rel = path.relative(root, resolved);
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
}

export async function execGit(cwd, args, { timeout = 15_000, env = process.env } = {}) {
  return execFileAsync('git', args, {
    cwd,
    env: { ...env },
    timeout,
    maxBuffer: 24 * 1024 * 1024,
    windowsHide: true,
    encoding: 'utf8',
  });
}

function execGitWithStdin(cwd, args, stdinText, { timeout = 15_000 } = {}) {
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

    child.stdout.on('data', (c) => { stdout += c.toString('utf8'); });
    child.stderr.on('data', (c) => { stderr += c.toString('utf8'); });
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
} = {}) {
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
      message: `Primary working tree has ${dirtyCount} modified and ${untrackedCount} untracked file(s). Isolated worktrees branch from HEAD and will NOT include uncommitted edits (and Apply Patch requires a clean tree).`,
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
 * Inspect git repo state without modifying anything.
 */
export async function inspectGitRepo(cwd) {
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
 * Create an isolated detached temp worktree under `os.tmpdir()/pi-bakeoff/<runId>-<slot>`.
 */
export async function createTempWorktree({ repoRoot, baseCommit, runId, slot, tmpBase = os.tmpdir() }) {
  const root = getBakeoffTempRoot(tmpBase);
  await fs.mkdir(root, { recursive: true });
  const safeRun = String(runId || crypto.randomBytes(4).toString('hex')).replace(/[^a-zA-Z0-9_-]/g, '');
  const safeSlot = slot === 'b' ? 'b' : 'a';
  const wtPath = path.join(root, `${safeRun}-${safeSlot}`);
  if (!isSafeBakeoffWorktreePath(wtPath, tmpBase)) {
    throw new Error(`Refusing unsafe worktree path: ${wtPath}`);
  }
  await execGit(repoRoot, ['worktree', 'add', '--detach', wtPath, baseCommit], { timeout: 30_000 });
  return wtPath;
}

/**
 * Capture tracked + untracked changes inside a contender's temp worktree
 * without touching the primary repository.
 */
export async function captureWorktreeDiff({ wtPath, baseCommit, maxDiffBytes = MAX_DIFF_BYTES_PER_SLOT }) {
  // Stage all working tree changes (including new untracked files) inside the
  // isolated temp worktree so numstat + unified diff capture everything accurately.
  await execGit(wtPath, ['add', '-A'], { timeout: 20_000 });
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
export async function resolveUniqueBakeoffBranch(repoRoot, slug, slot) {
  const base = `bakeoff/${slug}-${slot === 'b' ? 'b' : 'a'}`;
  for (let i = 1; i <= 50; i += 1) {
    const candidate = i === 1 ? base : `${base}-${i}`;
    try {
      await execGit(repoRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${candidate}`]);
      // Branch exists; try next suffix.
    } catch {
      return candidate;
    }
  }
  return `${base}-${Date.now().toString(36)}`;
}

async function resolveCommitIdentityArgs(repoRoot) {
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
export async function applyWinnerAsBranch({ repoRoot, wtPath, baseCommit, slug, slot, model, task }) {
  await execGit(wtPath, ['add', '-A'], { timeout: 20_000 });
  const { stdout: diffVsBase } = await execGit(wtPath, ['diff', '--cached', '--name-only', baseCommit]);
  if (!diffVsBase.trim()) {
    throw new Error('Winner worktree has no changes to commit.');
  }

  const branchName = await resolveUniqueBakeoffBranch(repoRoot, slug, slot);
  // Only create a new commit if there are staged working-tree changes on top of
  // wtPath HEAD (in case the agent already created a commit inside the worktree).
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
export async function applyWinnerAsPatch({ repoRoot, wtPath, baseCommit }) {
  await execGit(wtPath, ['add', '-A'], { timeout: 20_000 });
  const { stdout: patch } = await execGit(wtPath, ['diff', '--cached', '--binary', baseCommit], { timeout: 20_000 });
  if (!patch.trim()) {
    throw new Error('Winner worktree has no changes to apply.');
  }

  // Dry-run check before touching the primary working tree.
  await execGitWithStdin(repoRoot, ['apply', '--check', '--whitespace=nowarn'], patch, { timeout: 20_000 });
  await execGitWithStdin(repoRoot, ['apply', '--whitespace=nowarn'], patch, { timeout: 20_000 });
  return { patchBytes: Buffer.byteLength(patch, 'utf8') };
}

function delay(ms) {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    if (typeof t.unref === 'function') t.unref();
  });
}

/**
 * Guaranteed Windows-safe worktree removal with retry backoff + prune fallback.
 * Never touches any path outside `os.tmpdir()/pi-bakeoff`.
 */
export async function removeWorktreeSafe(repoRoot, wtPath, { tmpBase = os.tmpdir(), retryDelaysMs = [150, 400, 800] } = {}) {
  if (!wtPath) return { removed: true, pruned: false };
  if (!isSafeBakeoffWorktreePath(wtPath, tmpBase)) {
    throw new Error(`Refusing to remove non-bakeoff path: ${wtPath}`);
  }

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
