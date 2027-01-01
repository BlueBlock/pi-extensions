/**
 * Language & infrastructure high-signal bug & security review checklists for
 * pi-live-reviewer.
 *
 * - Enabled by default for C#/.NET, Rust, TypeScript/JS, PowerShell, Python,
 *   Go, Docker/CI/IaC, SQL/Migrations, C/C++, and Bash/Shell (10 packs — fits
 *   within PiChamber's 12-field form limit).
 * - Auto-activated ONLY when the current diff touches matching file extensions
 *   or paths (zero extra tokens when reviewing unrelated file types or disabled).
 * - Focused strictly on real defects, concurrency hazards, resource leaks, and
 *   security vulnerabilities (no style/formatting bikeshedding).
 */

export type LanguagePackId =
  | 'csharp'
  | 'rust'
  | 'typescript'
  | 'powershell'
  | 'python'
  | 'go'
  | 'docker'
  | 'sql'
  | 'cpp'
  | 'bash';

export interface LanguageRulePack {
  readonly id: LanguagePackId;
  readonly label: string;
  readonly shortLabel: string;
  readonly formLabel: string;
  readonly extensions: readonly string[];
  readonly basenames: readonly string[];
  readonly pathPatterns: readonly RegExp[];
  readonly rules: readonly string[];
}

export type LanguageRulesMap = Record<LanguagePackId, boolean>;
export type LanguageRulesInput = Partial<LanguageRulesMap> | Record<string, unknown> | null | undefined;

export interface DetectLanguagePacksOptions {
  files?: readonly string[];
  diffText?: string;
  languageRules?: LanguageRulesInput;
}

export type ParseLanguageRuleArgsResult =
  | { updated: LanguageRulesMap; changed: boolean; error?: undefined }
  | { error: string; updated?: undefined; changed?: undefined };

export const LANGUAGE_RULE_PACKS: readonly LanguageRulePack[] = Object.freeze([
  Object.freeze({
    id: 'csharp',
    label: 'C# / .NET',
    shortLabel: 'C#',
    formLabel: 'C# / .NET — async deadlocks, disposal, CancellationToken, injection',
    extensions: Object.freeze(['.cs', '.csx', '.csproj', '.props', '.targets', '.razor', '.cshtml']),
    basenames: Object.freeze([]),
    pathPatterns: Object.freeze([]),
    rules: Object.freeze([
      'Async & concurrency: flag `async void` (outside UI event handlers), sync-over-async deadlocks (`.Result`/`.Wait()`/`.GetAwaiter().GetResult()`), `lock` held across `await`, and unsynchronized shared mutable state.',
      'DI, resources & cancellation: flag captive dependencies (scoped service captured in a singleton), per-request `new HttpClient()` socket exhaustion, undisposed `IDisposable`/`IAsyncDisposable` handles/streams/timers/semaphores, dropped `CancellationToken` propagation on async I/O or retry delays, and `StopAsync()`/`DisposeAsync()` paths that hang instead of cancelling in-flight work and rejecting queued jobs.',
      'Security, safety & AOT: flag SQL/command/path-traversal injection, unsafe deserialization (`BinaryFormatter`, `TypeNameHandling.All`/`Auto`), null-deref bugs at trust boundaries, P/Invoke handle leaks, and reflection/unannotated `JsonSerializer` calls that break NativeAOT trimming when `PublishAot` is used.',
    ]),
  }),
  Object.freeze({
    id: 'rust',
    label: 'Rust',
    shortLabel: 'Rust',
    formLabel: 'Rust — unsafe soundness, panics/unwrap, async locks, path/cmd safety',
    extensions: Object.freeze(['.rs']),
    basenames: Object.freeze(['cargo.toml']),
    pathPatterns: Object.freeze([]),
    rules: Object.freeze([
      'Soundness & panics: scrutinize every `unsafe` block for aliasing, lifetime, or FFI UB, and flag `.unwrap()`/`.expect()` or unchecked slice indexing on untrusted input or fallible I/O paths.',
      'Async & concurrency: flag `std::sync::Mutex`/`RwLock` guards held across `.await`, blocking syscalls/CPU loops inside async tasks without `spawn_blocking`, and lock-ordering deadlocks.',
      'Security & arithmetic: flag `Path::join` traversal (joining absolute or `..` user paths escapes the base dir), command/argument injection, unchecked integer overflow or narrowing `as` casts on sizes/offsets, non-constant-time secret comparisons, and `Debug`/log leakage of secrets.',
    ]),
  }),
  Object.freeze({
    id: 'typescript',
    label: 'TypeScript / JS',
    shortLabel: 'TS/JS',
    formLabel: 'TypeScript / JS — XSS/SSRF/injection, promises, trust boundaries, leaks',
    extensions: Object.freeze(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']),
    basenames: Object.freeze([]),
    pathPatterns: Object.freeze([]),
    rules: Object.freeze([
      'Security & trust boundaries: flag XSS (`innerHTML`/`dangerouslySetInnerHTML`), SSRF (unvalidated URLs, redirects, or private-IP DNS), SQL/command/tar-flag/path-traversal/symlink (`realpath`) injection, prototype pollution (`__proto__`/`constructor`), missing/fail-open auth or non-timing-safe token checks, unbounded request body reads (missing 413 size cap), and unvalidated external JSON cast via `as any`.',
      'Async & lifecycle: flag floating/unhandled Promises, shared-state races across `await`, missing `AbortSignal`/timeout propagation (especially `stop()`/`close()` hanging on in-flight I/O or draining queued work instead of aborting), registering `signal.addEventListener("abort", ...)` without checking `if (signal?.aborted)` first (or deferring work via microtasks after `abort()` already fired, leaving promises permanently unsettled), unbounded in-memory dedupe/idempotency caches or permanently poisoned failed keys, and leaked timers, listeners, streams, or child processes.',
      'State & persistence invariants: flag stale closures or missing cleanup in UI effects/subscriptions, and input-normalization/encoding mismatches where a persisted write can break subsequent reads.',
    ]),
  }),
  Object.freeze({
    id: 'powershell',
    label: 'PowerShell',
    shortLabel: 'PowerShell',
    formLabel: 'PowerShell — Invoke-Expression/injection, LiteralPath, error checks, secrets',
    extensions: Object.freeze(['.ps1', '.psm1', '.psd1']),
    basenames: Object.freeze([]),
    pathPatterns: Object.freeze([]),
    rules: Object.freeze([
      'Injection & path safety: flag `Invoke-Expression` (`iex`), string-interpolated command/SQL execution, `-Path` instead of `-LiteralPath` on arbitrary/user paths (wildcard `[ ]`/`*` traps), and Windows native empty-arg quoting pitfalls.',
      'Error handling & destructive ops: flag missing `$ErrorActionPreference = \'Stop\'` or `Set-StrictMode` in mutating/deploy scripts, unchecked `$LASTEXITCODE` after native executables, and unguarded `Remove-Item -Recurse`/`Move-Item` paths (including junction/symlink traversal risks).',
      'Secrets & semantics: flag plaintext secrets/tokens leaked into command lines, URLs, logs, or transcripts, plus single-item vs array pipeline unwrapping bugs and `$null` comparison-order traps (`$null -eq $x`).',
    ]),
  }),
  Object.freeze({
    id: 'python',
    label: 'Python',
    shortLabel: 'Python',
    formLabel: 'Python — eval/pickle/shell injection, mutable defaults, async blocking, leaks',
    extensions: Object.freeze(['.py', '.pyi', '.pyw']),
    basenames: Object.freeze(['pyproject.toml']),
    pathPatterns: Object.freeze([]),
    rules: Object.freeze([
      'Security & deserialization: flag `eval`/`exec`, `pickle`/`yaml.load` without `SafeLoader`, `subprocess(..., shell=True)` with interpolated inputs, SQL string formatting, SSRF, and path traversal (`os.path.join` with absolute or `..` segments).',
      'Correctness & state: flag mutable default arguments (`def f(x=[])`), bare `except:` swallowing `KeyboardInterrupt`/`SystemExit` or hiding real failures, and late-binding loop closure bugs.',
      'Resources & async: flag unclosed files/sockets/connections (missing `with` context managers), blocking sync I/O inside `async def` coroutines, and missing timeouts on outbound HTTP/subprocess calls.',
    ]),
  }),
  Object.freeze({
    id: 'go',
    label: 'Go',
    shortLabel: 'Go',
    formLabel: 'Go — goroutine/context leaks, unchecked errors, data races, path/SQL safety',
    extensions: Object.freeze(['.go']),
    basenames: Object.freeze(['go.mod']),
    pathPatterns: Object.freeze([]),
    rules: Object.freeze([
      'Concurrency & context: flag goroutine leaks (blocked channels/missing `ctx.Done()` exit), unsynchronized concurrent map/struct access (data races), copying `sync.Mutex` values, and uncancelled `context.WithCancel`/`WithTimeout` or ignored `ctx`.',
      'Errors & resources: flag ignored error returns (`_` on I/O, close-on-write, or `json.Unmarshal`), unclosed `http.Response.Body`/files/rows (`defer` placed before error check or inside tight loops), and `nil` interface/pointer dereferences.',
      'Security & slices: flag SQL/command/path-traversal injection (`filepath.Join` without containment check after `filepath.Clean`), SSRF/missing HTTP client timeouts, and slice aliasing/bounds panics.',
    ]),
  }),
  Object.freeze({
    id: 'docker',
    label: 'Docker / CI / IaC',
    shortLabel: 'Docker/CI',
    formLabel: 'Docker / CI / IaC — unpinned actions, pull_request_target, root/privileged, secrets',
    extensions: Object.freeze(['.dockerfile', '.tf', '.tfvars']),
    basenames: Object.freeze(['dockerfile', 'compose.yml', 'compose.yaml', 'docker-compose.yml', 'docker-compose.yaml']),
    pathPatterns: Object.freeze([
      /(?:^|\/)dockerfile\.[a-z0-9._-]+$/i,
      /(?:^|\/)(?:docker-)?compose\.[a-z0-9._-]+\.ya?ml$/i,
      /(?:^|\/)\.github\/workflows\/[^/]+\.ya?ml$/i,
    ]),
    rules: Object.freeze([
      'CI supply-chain safety: flag unpinned third-party GitHub Actions (tags instead of full 40-char commit SHAs), `pull_request_target` checking out untrusted PR code, overly broad `permissions` (missing least-privilege `contents: read`), and untrusted `${{ github.event.* }}` interpolation inside `run:` shell scripts.',
      'Containers & runtime privilege: flag `privileged: true`, host Docker socket mounts (`/var/run/docker.sock`) without isolation, root user execution in production images when a non-root `USER` is feasible, and `curl | sh` without checksum/signature verification.',
      'IaC & secret leakage: flag hardcoded credentials/tokens or secrets passed via Dockerfile `ARG`/`ENV` (baked into image layers), overly permissive firewall/IAM wildcards (`0.0.0.0/0` on admin ports, `*` admin policies), and unencrypted/public storage defaults.',
    ]),
  }),
  Object.freeze({
    id: 'sql',
    label: 'SQL / Migrations',
    shortLabel: 'SQL',
    formLabel: 'SQL / Migrations — destructive/locking DDL, missing WHERE/tx, dynamic SQL injection',
    extensions: Object.freeze(['.sql']),
    basenames: Object.freeze([]),
    pathPatterns: Object.freeze([]),
    rules: Object.freeze([
      'Destructive & locking DDL: flag unguarded `DROP TABLE`/`TRUNCATE`/`DELETE`/`UPDATE` missing a `WHERE` clause, long-running table-locking `ALTER TABLE` or non-concurrent index builds on large production tables, and irreversible down-migration data loss.',
      'Transactions & integrity: flag multi-statement migrations missing explicit transaction boundaries or idempotency guards where partial failure corrupts schema state, and missing foreign-key/index coverage on new join or lookup columns.',
      'Dynamic SQL injection: flag `EXEC`/`EXECUTE`/string-concatenated dynamic SQL inside stored procedures, triggers, or migration scripts without strict parameterization or identifier quoting.',
    ]),
  }),
  Object.freeze({
    id: 'cpp',
    label: 'C / C++',
    shortLabel: 'C/C++',
    formLabel: 'C / C++ — UB, bounds/use-after-free, integer overflow, RAII/resource leaks',
    extensions: Object.freeze(['.c', '.cc', '.cpp', '.cxx', '.h', '.hh', '.hpp', '.hxx']),
    basenames: Object.freeze([]),
    pathPatterns: Object.freeze([]),
    rules: Object.freeze([
      'Memory safety & UB: flag out-of-bounds reads/writes, use-after-free, dangling references/pointers (returning pointers to locals, invalidated iterators), uninitialized memory reads, and strict-aliasing or signed-overflow UB.',
      'Arithmetic & C APIs: flag unchecked integer overflow/truncation in allocation or buffer size calculations, unsafe C string/buffer functions (`strcpy`, `sprintf`, `gets`), format-string vulnerabilities, and unchecked `malloc`/`new`/null-pointer dereferences.',
      'Ownership & concurrency: flag missing RAII (leaked heap memory, file descriptors, mutexes on early return/exception paths), data races on unsynchronized shared memory, and lock-ordering deadlocks.',
    ]),
  }),
  Object.freeze({
    id: 'bash',
    label: 'Bash / Shell',
    shortLabel: 'Bash',
    formLabel: 'Bash / Shell — set -euo pipefail, unquoted expansions, unsafe rm -rf, injection',
    extensions: Object.freeze(['.sh', '.bash', '.zsh']),
    basenames: Object.freeze([]),
    pathPatterns: Object.freeze([]),
    rules: Object.freeze([
      'Error handling & safety: flag scripts missing `set -euo pipefail` (or equivalent error checks), masked failures inside `local x=$(...)` or pipelines, and predictable temp-file paths instead of `mktemp` + `trap` cleanup.',
      'Quoting & destructive paths: flag unquoted variable/command expansions (`$var` causing word splitting and globbing), unsafe `rm -rf "$dir/"` where an empty variable targets `/`, and `cd "$dir"` without checking exit status.',
      'Command injection & secrets: flag `eval` or `sh -c` with untrusted inputs, injecting unescaped variables into `awk`/`sed`/`curl`, and secrets exposed via CLI flags (visible in `ps`) or `set -x` tracing.',
    ]),
  }),
]);

export const DEFAULT_LANGUAGE_RULES: Readonly<LanguageRulesMap> = Object.freeze(
  Object.fromEntries(LANGUAGE_RULE_PACKS.map((pack) => [pack.id, true])) as LanguageRulesMap,
);

/**
 * Normalize a persisted or partial language-rule map, defaulting every known
 * language to `true` unless explicitly disabled (`false`).
 */
export function normalizeLanguageRules(raw?: unknown): LanguageRulesMap {
  const src = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null;
  const out = {} as LanguageRulesMap;
  for (const pack of LANGUAGE_RULE_PACKS) {
    out[pack.id] = typeof src?.[pack.id] === 'boolean' ? (src[pack.id] as boolean) : true;
  }
  return out;
}

/**
 * Extract relative file paths from `diff --git a/... b/...` headers as a
 * fallback when callers pass only `diffText` without an explicit file list.
 */
export function extractDiffHeaderPaths(diffText: unknown): string[] {
  const paths: string[] = [];
  for (const line of String(diffText || '').split(/\r?\n/)) {
    if (!line.startsWith('diff --git ')) continue;
    const quoted = /^diff --git "a\/(?:[^"\\]|\\.)+" "b\/((?:[^"\\]|\\.)+)"$/.exec(line);
    const plain = !quoted ? /^diff --git a\/.+? b\/(.+)$/.exec(line) : null;
    const target = quoted?.[1] || plain?.[1];
    if (target) paths.push(target.trim());
  }
  return paths;
}

function matchesLanguagePack(filePath: string, pack: LanguageRulePack): boolean {
  const norm = String(filePath || '').trim().replace(/\\/g, '/').toLowerCase();
  if (!norm) return false;
  const base = norm.slice(norm.lastIndexOf('/') + 1);
  if (pack.basenames.includes(base)) return true;
  if (pack.extensions.some((ext) => base.endsWith(ext))) return true;
  if (Array.isArray(pack.pathPatterns) && pack.pathPatterns.some((re) => re.test(norm))) return true;
  return false;
}

/**
 * Return the enabled language packs that match at least one file in `files`.
 * Order matches `LANGUAGE_RULE_PACKS` for deterministic prompts.
 */
export function detectMatchingLanguagePacks({
  files = [],
  diffText = '',
  languageRules = DEFAULT_LANGUAGE_RULES,
}: DetectLanguagePacksOptions = {}): LanguageRulePack[] {
  const normalized = normalizeLanguageRules(languageRules);
  const candidateFiles = Array.isArray(files) && files.length > 0
    ? files
    : extractDiffHeaderPaths(diffText);
  if (candidateFiles.length === 0) return [];

  return LANGUAGE_RULE_PACKS.filter((pack) => (
    normalized[pack.id] && candidateFiles.some((f) => matchesLanguagePack(f, pack))
  ));
}

/**
 * Build a concise prompt section for the matched language packs, or '' when none apply.
 */
export function buildLanguageGuidanceSection(matchedPacks: readonly LanguageRulePack[]): string {
  if (!Array.isArray(matchedPacks) || matchedPacks.length === 0) return '';
  const lines = [
    'Language-specific best-practice checks (apply ONLY to real bugs, safety, or security risks in matching files; still ignore WIP incomplete wiring and pure style nits):',
  ];
  for (const pack of matchedPacks) {
    lines.push(`[${pack.label}]`);
    for (const rule of pack.rules) {
      lines.push(`- ${rule}`);
    }
  }
  return lines.join('\n');
}

export function formatEnabledLanguageSummary(
  languageRules?: LanguageRulesInput,
  { short = false }: { short?: boolean } = {},
): string {
  const normalized = normalizeLanguageRules(languageRules);
  const enabled = LANGUAGE_RULE_PACKS.filter((p) => normalized[p.id]);
  if (enabled.length === 0) return 'None (disabled)';
  return enabled.map((p) => (short ? p.shortLabel : p.label)).join(', ');
}

/**
 * Parse inline CLI rule overrides such as `csharp=off rust=on` or `all=on` / `all=off`.
 * Returns `{ updated, changed }` or `{ error }` when syntax is invalid.
 */
export function parseLanguageRuleArgs(
  argsText: unknown,
  currentRules: LanguageRulesInput = DEFAULT_LANGUAGE_RULES,
): ParseLanguageRuleArgsResult {
  const tokens = String(argsText || '').trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return { updated: normalizeLanguageRules(currentRules), changed: false };

  const updated = normalizeLanguageRules(currentRules);
  const validIds = new Set<string>(LANGUAGE_RULE_PACKS.map((p) => p.id));
  const aliases: Record<string, LanguagePackId> = {
    'c#': 'csharp',
    cs: 'csharp',
    dotnet: 'csharp',
    rs: 'rust',
    ts: 'typescript',
    js: 'typescript',
    javascript: 'typescript',
    ps: 'powershell',
    ps1: 'powershell',
    pwsh: 'powershell',
    py: 'python',
    golang: 'go',
    dockerfile: 'docker',
    ci: 'docker',
    iac: 'docker',
    terraform: 'docker',
    tf: 'docker',
    postgres: 'sql',
    sqlite: 'sql',
    migrations: 'sql',
    c: 'cpp',
    'c++': 'cpp',
    cc: 'cpp',
    sh: 'bash',
    shell: 'bash',
    zsh: 'bash',
  };

  let changed = false;
  for (const tok of tokens) {
    const eq = tok.indexOf('=');
    if (eq <= 0) {
      return { error: `Expected <lang>=on|off (e.g. csharp=off rust=on), got "${tok}".` };
    }
    const rawKey = tok.slice(0, eq).toLowerCase();
    const rawVal = tok.slice(eq + 1).toLowerCase();
    let boolVal: boolean;
    if (rawVal === 'on' || rawVal === 'true' || rawVal === '1') boolVal = true;
    else if (rawVal === 'off' || rawVal === 'false' || rawVal === '0') boolVal = false;
    else return { error: `Invalid value "${rawVal}" for "${rawKey}" (use on or off).` };

    if (rawKey === 'all') {
      for (const pack of LANGUAGE_RULE_PACKS) {
        if (updated[pack.id] !== boolVal) {
          updated[pack.id] = boolVal;
          changed = true;
        }
      }
      continue;
    }

    const resolvedId: LanguagePackId | undefined = validIds.has(rawKey)
      ? (rawKey as LanguagePackId)
      : aliases[rawKey];
    if (!resolvedId) {
      return { error: `Unknown language "${rawKey}". Valid: ${LANGUAGE_RULE_PACKS.map((p) => p.id).join(', ')}, all.` };
    }
    if (updated[resolvedId] !== boolVal) {
      updated[resolvedId] = boolVal;
      changed = true;
    }
  }
  return { updated, changed };
}
