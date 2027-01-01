/**
 * Single-flight cancel-superseded review queue and opt-in auto-steer loop guard
 * for pi-live-reviewer.
 */

export const DEFAULT_AUTO_STEER_COOLDOWN_MS = 30_000;
export const DEFAULT_MAX_CONSECUTIVE_AUTO_STEERS = 3;

export type AutoSendMode = 'critical_only' | 'critical_and_warning' | 'off';
export type EnqueueOutcome = 'started' | 'superseded_active' | 'deduped_in_flight' | 'ignored';

export interface QueueJobLike {
  diffHash?: string;
  force?: boolean;
}

export interface SingleFlightQueueOptions<TJob extends QueueJobLike, TResult> {
  executor: (job: TJob, signal: AbortSignal, seq: number) => Promise<TResult> | TResult;
  onStart?: (job: TJob, seq: number) => void;
  onComplete?: (result: TResult, job: TJob, seq: number) => void;
  onError?: (error: unknown, job: TJob, seq: number) => void;
  onSuperseded?: (oldJob: TJob, newJob: TJob) => void;
}

interface ActiveJobRecord<TJob> {
  seq: number;
  job: TJob;
  controller: AbortController;
  superseded: boolean;
  cancelled: boolean;
}

export interface AutoSteerFindingLike {
  id?: string;
  fingerprint?: string;
  severity?: string;
  title?: string;
  dismissed?: boolean;
  sent?: boolean;
}

export interface AutoSteerGuardOptions {
  cooldownMs?: number;
  maxConsecutive?: number;
  now?: () => number;
}

export interface AutoSteerEvaluateOptions<TFinding extends AutoSteerFindingLike> {
  mode?: AutoSendMode | string;
  diffHash?: string;
  findings?: readonly TFinding[];
}

export interface AutoSteerEvaluation<TFinding extends AutoSteerFindingLike> {
  allow: boolean;
  findings: TFinding[];
  reason: string;
}

/**
 * Guarantees at most one active background review at a time.
 * When a newer diff arrives while a review is still running:
 * - Same `diffHash` (and not `force`): ignored (keeps current in-flight job).
 * - Newer `diffHash` (or `force`): aborts the active job (marking it superseded)
 *   and runs only the latest queued job once the active job settles.
 */
export class SingleFlightReviewQueue<
  TJob extends QueueJobLike = QueueJobLike,
  TResult = unknown,
> {
  _executor: (job: TJob, signal: AbortSignal, seq: number) => Promise<TResult> | TResult;
  _onStart: (job: TJob, seq: number) => void;
  _onComplete: (result: TResult, job: TJob, seq: number) => void;
  _onError: (error: unknown, job: TJob, seq: number) => void;
  _onSuperseded: (oldJob: TJob, newJob: TJob) => void;
  _seq: number;
  _active: ActiveJobRecord<TJob> | null;
  _pending: TJob | null;
  _draining: boolean;

  constructor(options: SingleFlightQueueOptions<TJob, TResult>) {
    const {
      executor,
      onStart,
      onComplete,
      onError,
      onSuperseded,
    } = options || ({} as SingleFlightQueueOptions<TJob, TResult>);
    if (typeof executor !== 'function') {
      throw new TypeError('SingleFlightReviewQueue requires an executor function');
    }
    this._executor = executor;
    this._onStart = onStart || (() => {});
    this._onComplete = onComplete || (() => {});
    this._onError = onError || (() => {});
    this._onSuperseded = onSuperseded || (() => {});

    this._seq = 0;
    this._active = null;
    this._pending = null;
    this._draining = false;
  }

  get isRunning(): boolean {
    return this._active !== null;
  }

  get activeJob(): TJob | null {
    return this._active?.job || null;
  }

  get pendingJob(): TJob | null {
    return this._pending;
  }

  /**
   * Enqueue a review job `{ diffHash, force, ... }`.
   * Returns `'started' | 'superseded_active' | 'deduped_in_flight' | 'ignored'`.
   */
  enqueue(job: TJob): EnqueueOutcome {
    if (!job || typeof job !== 'object') return 'ignored';
    if (this._active) {
      if (!job.force && job.diffHash && this._active.job.diffHash === job.diffHash && !this._pending) {
        return 'deduped_in_flight';
      }
      this._pending = job;
      if (!this._active.superseded && !this._active.cancelled) {
        this._active.superseded = true;
        try {
          this._active.controller.abort(new Error('superseded'));
        } catch {}
        this._onSuperseded(this._active.job, job);
      }
      return 'superseded_active';
    }

    this._startJob(job);
    return 'started';
  }

  cancelAll(reason = 'cancelled'): void {
    this._pending = null;
    if (this._active) {
      this._active.cancelled = true;
      try {
        this._active.controller.abort(new Error(reason));
      } catch {}
    }
  }

  _startJob(job: TJob): void {
    const seq = ++this._seq;
    const controller = new AbortController();
    const record: ActiveJobRecord<TJob> = { seq, job, controller, superseded: false, cancelled: false };
    this._active = record;
    this._onStart(job, seq);

    let execution: Promise<TResult>;
    try {
      execution = Promise.resolve(this._executor(job, controller.signal, seq));
    } catch (error) {
      execution = Promise.reject(error);
    }

    execution.then(
      (result) => {
        if (this._active === record) {
          this._active = null;
        }
        const isStale = record.superseded || record.cancelled || seq !== this._seq;
        if (!isStale) {
          this._onComplete(result, job, seq);
        }
        this._drainPending();
      },
      (error: unknown) => {
        if (this._active === record) {
          this._active = null;
        }
        const isStale = record.superseded || record.cancelled || seq !== this._seq;
        if (!isStale) {
          this._onError(error, job, seq);
        }
        this._drainPending();
      },
    );
  }

  _drainPending(): void {
    if (this._draining || this._active || !this._pending) return;
    this._draining = true;
    try {
      const next = this._pending;
      this._pending = null;
      this._startJob(next);
    } finally {
      this._draining = false;
    }
  }
}

/**
 * Multi-layer loop/dedupe guard for opt-in "Auto-send Critical" mode so GPU 1 and
 * GPU 2 cannot ping-pong endlessly without human intervention.
 */
export class AutoSteerGuard {
  cooldownMs: number;
  maxConsecutive: number;
  _now: () => number;
  sentFingerprints: Set<string>;
  autoSentFingerprints: Set<string>;
  sentDiffHashes: Set<string>;
  lastSentAt: number;
  consecutiveCount: number;
  pausedByCap: boolean;

  constructor({
    cooldownMs = DEFAULT_AUTO_STEER_COOLDOWN_MS,
    maxConsecutive = DEFAULT_MAX_CONSECUTIVE_AUTO_STEERS,
    now = () => Date.now(),
  }: AutoSteerGuardOptions = {}) {
    this.cooldownMs = Math.max(0, Number(cooldownMs) || 0);
    this.maxConsecutive = Math.max(1, Number(maxConsecutive) || DEFAULT_MAX_CONSECUTIVE_AUTO_STEERS);
    this._now = now;
    this.sentFingerprints = new Set<string>();
    this.autoSentFingerprints = new Set<string>();
    this.sentDiffHashes = new Set<string>();
    this.lastSentAt = 0;
    this.consecutiveCount = 0;
    this.pausedByCap = false;
  }

  /**
   * Call when the human submits a new prompt (`input` event from user/UI) to
   * reset the consecutive auto-steer circuit breaker.
   */
  noteHumanInput(): void {
    this.consecutiveCount = 0;
    this.pausedByCap = false;
  }

  markDismissedOrSent(fingerprints: readonly (string | null | undefined)[] = []): void {
    for (const fp of fingerprints) {
      if (fp) this.sentFingerprints.add(fp);
    }
  }

  resetSession(): void {
    this.sentFingerprints.clear();
    this.autoSentFingerprints.clear();
    this.sentDiffHashes.clear();
    this.lastSentAt = 0;
    this.consecutiveCount = 0;
    this.pausedByCap = false;
  }

  /**
   * Decide which findings (if any) are eligible to auto-send right now.
   * Supports `critical_only` (Critical findings) and `critical_and_warning`
   * (Critical + Warning findings), guarded by cooldown, diffHash, fingerprint,
   * and consecutive-steer caps.
   * Returns `{ allow: boolean, findings: array, reason: string }`.
   */
  evaluate<TFinding extends AutoSteerFindingLike>({
    mode = 'off',
    diffHash = '',
    findings = [],
  }: AutoSteerEvaluateOptions<TFinding> = {}): AutoSteerEvaluation<TFinding> {
    if (mode !== 'critical_only' && mode !== 'critical_and_warning') {
      return { allow: false, findings: [], reason: 'disabled' };
    }
    if (this.pausedByCap || this.consecutiveCount >= this.maxConsecutive) {
      this.pausedByCap = true;
      return { allow: false, findings: [], reason: 'max_consecutive_reached' };
    }
    if (diffHash && this.sentDiffHashes.has(diffHash)) {
      return { allow: false, findings: [], reason: 'diff_already_steered' };
    }

    const nowMs = this._now();
    if (this.lastSentAt > 0 && nowMs - this.lastSentAt < this.cooldownMs) {
      return { allow: false, findings: [], reason: 'cooldown_active' };
    }

    const allowWarning = mode === 'critical_and_warning';
    const eligible = (findings || []).filter((f): f is TFinding => Boolean(
      f
      && !f.dismissed
      && !f.sent
      && (f.severity === 'critical' || (allowWarning && f.severity === 'warning'))
      && f.fingerprint
      && !this.sentFingerprints.has(f.fingerprint),
    ));

    if (eligible.length === 0) {
      return { allow: false, findings: [], reason: allowWarning ? 'no_new_actionable_findings' : 'no_new_critical_findings' };
    }

    return { allow: true, findings: eligible, reason: 'ok' };
  }

  recordSent({
    diffHash = '',
    findings = [],
  }: { diffHash?: string; findings?: readonly AutoSteerFindingLike[] } = {}): void {
    this.lastSentAt = this._now();
    this.consecutiveCount += 1;
    if (diffHash) this.sentDiffHashes.add(diffHash);
    for (const f of findings) {
      if (f?.fingerprint) {
        this.sentFingerprints.add(f.fingerprint);
        this.autoSentFingerprints.add(f.fingerprint);
      }
    }
    if (this.consecutiveCount >= this.maxConsecutive) {
      this.pausedByCap = true;
    }
  }
}
