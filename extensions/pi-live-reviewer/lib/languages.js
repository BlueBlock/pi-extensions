/**
 * Language-specific high-signal bug & security review checklists for
 * pi-live-reviewer.
 *
 * - Enabled by default for C#/.NET, Rust, TypeScript/JS, PowerShell, Python, and Go.
 * - Auto-activated ONLY when the current diff touches matching file extensions
 *   (zero extra tokens when reviewing unrelated file types or when disabled).
 * - Focused strictly on real defects, concurrency hazards, resource leaks, and
 *   security vulnerabilities (no style/formatting bikeshedding).
 */

export const LANGUAGE_RULE_PACKS = Object.freeze([
  Object.freeze({
    id: 'csharp',
    label: 'C# / .NET',
    shortLabel: 'C#',
    formLabel: 'C# / .NET — async deadlocks, disposal, CancellationToken, injection',
    extensions: Object.freeze(['.cs', '.csx', '.csproj', '.props', '.targets', '.razor', '.cshtml']),
    basenames: Object.freeze([]),
    rules: Object.freeze([
      'Async & concurrency: flag `async void` (outside UI event handlers), sync-over-async deadlocks (`.Result`/`.Wait()`/`.GetAwaiter().GetResult()`), `lock` held across `await`, and unsynchronized shared mutable state.',
      'DI, resources & cancellation: flag captive dependencies (scoped service captured in a singleton), per-request `new HttpClient()` socket exhaustion, undisposed `IDisposable`/`IAsyncDisposable` handles/streams/timers/semaphores, and dropped `CancellationToken` propagation on async I/O.',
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
    rules: Object.freeze([
      'Security & trust boundaries: flag XSS (`innerHTML`/`dangerouslySetInnerHTML`), SSRF (unvalidated URLs, redirects, or private-IP DNS), SQL/command/path-traversal injection, prototype pollution (`__proto__`/`constructor`), missing auth/origin/CSRF checks or non-timing-safe token checks on endpoints, and unvalidated external JSON cast via `as any`.',
      'Async & lifecycle: flag floating/unhandled Promises, shared-state races across `await`, missing `AbortSignal`/timeout propagation, and leaked timers, listeners, streams, or child processes.',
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
    rules: Object.freeze([
      'Concurrency & context: flag goroutine leaks (blocked channels/missing `ctx.Done()` exit), unsynchronized concurrent map/struct access (data races), copying `sync.Mutex` values, and uncancelled `context.WithCancel`/`WithTimeout` or ignored `ctx`.',
      'Errors & resources: flag ignored error returns (`_` on I/O, close-on-write, or `json.Unmarshal`), unclosed `http.Response.Body`/files/rows (`defer` placed before error check or inside tight loops), and `nil` interface/pointer dereferences.',
      'Security & slices: flag SQL/command/path-traversal injection (`filepath.Join` without containment check after `filepath.Clean`), SSRF/missing HTTP client timeouts, and slice aliasing/bounds panics.',
    ]),
  }),
]);

export const DEFAULT_LANGUAGE_RULES = Object.freeze(
  Object.fromEntries(LANGUAGE_RULE_PACKS.map((pack) => [pack.id, true])),
);

/**
 * Normalize a persisted or partial language-rule map, defaulting every known
 * language to `true` unless explicitly disabled (`false`).
 */
export function normalizeLanguageRules(raw) {
  const out = {};
  for (const pack of LANGUAGE_RULE_PACKS) {
    out[pack.id] = typeof raw?.[pack.id] === 'boolean' ? raw[pack.id] : true;
  }
  return out;
}

/**
 * Extract relative file paths from `diff --git a/... b/...` headers as a
 * fallback when callers pass only `diffText` without an explicit file list.
 */
export function extractDiffHeaderPaths(diffText) {
  const paths = [];
  for (const line of String(diffText || '').split(/\r?\n/)) {
    if (!line.startsWith('diff --git ')) continue;
    const match = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
    if (match?.[2]) paths.push(match[2].trim());
  }
  return paths;
}

function matchesLanguagePack(filePath, pack) {
  const norm = String(filePath || '').trim().replace(/\\/g, '/').toLowerCase();
  if (!norm) return false;
  const base = norm.slice(norm.lastIndexOf('/') + 1);
  if (pack.basenames.includes(base)) return true;
  return pack.extensions.some((ext) => base.endsWith(ext));
}

/**
 * Return the enabled language packs that match at least one file in `files`.
 * Order matches `LANGUAGE_RULE_PACKS` for deterministic prompts.
 */
export function detectMatchingLanguagePacks({
  files = [],
  diffText = '',
  languageRules = DEFAULT_LANGUAGE_RULES,
} = {}) {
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
export function buildLanguageGuidanceSection(matchedPacks) {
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

export function formatEnabledLanguageSummary(languageRules, { short = false } = {}) {
  const normalized = normalizeLanguageRules(languageRules);
  const enabled = LANGUAGE_RULE_PACKS.filter((p) => normalized[p.id]);
  if (enabled.length === 0) return 'None (disabled)';
  return enabled.map((p) => (short ? p.shortLabel : p.label)).join(', ');
}

/**
 * Parse inline CLI rule overrides such as `csharp=off rust=on` or `all=on` / `all=off`.
 * Returns `{ updated, changed }` or `{ error }` when syntax is invalid.
 */
export function parseLanguageRuleArgs(argsText, currentRules = DEFAULT_LANGUAGE_RULES) {
  const tokens = String(argsText || '').trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return { updated: normalizeLanguageRules(currentRules), changed: false };

  const updated = normalizeLanguageRules(currentRules);
  const validIds = new Set(LANGUAGE_RULE_PACKS.map((p) => p.id));
  const aliases = {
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
  };

  let changed = false;
  for (const tok of tokens) {
    const eq = tok.indexOf('=');
    if (eq <= 0) {
      return { error: `Expected <lang>=on|off (e.g. csharp=off rust=on), got "${tok}".` };
    }
    const rawKey = tok.slice(0, eq).toLowerCase();
    const rawVal = tok.slice(eq + 1).toLowerCase();
    let boolVal;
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

    const resolvedId = validIds.has(rawKey) ? rawKey : aliases[rawKey];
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
