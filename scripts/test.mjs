#!/usr/bin/env node
/**
 * Cross-platform syntax check, manifest check, PiChamber API v1 contract check,
 * offline-panel size/CDN check, spawn-helper parity check, and unit test runner
 * for all extensions under ./extensions/. Zero external deps.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const checkOnly = process.argv.includes('--check-only');
const PANEL_MAX_BYTES = 256 * 1024;
const MAX_RAIL_PANELS = 4;

const ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const CONTROL_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,39}$/;
const COMMAND_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;

// PiChamber's resolveExtensionControlIcon allowlist (packages/ui/src/plugins/icons.ts).
// Unknown or omitted icons return null and disable compact icon-only footer pills.
const ALLOWED_CONTROL_ICONS = new Set([
  'artboard',
  'robot-2',
  'puzzle',
  'lightbulb',
  'shield-check',
  'eye',
  'brain',
  'search',
]);

function stripJsComments(src) {
  let out = '';
  let quote = null;
  let escaped = false;
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    const next = src[i + 1];
    if (quote) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '/' && next === '/') {
      while (i < src.length && src[i] !== '\n') i += 1;
      out += '\n';
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) i += 1;
      i += 1;
      out += ' ';
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
    }
    out += ch;
  }
  return out;
}

function extractControlTopLevelBodies(src) {
  const clean = stripJsComments(src);
  const bodies = [];
  const callRe = /\bpichamber\.control\s*\(\s*[^,]+,\s*\{/g;
  let match;
  while ((match = callRe.exec(clean)) !== null) {
    const start = match.index + match[0].length - 1;
    let depth = 0;
    let quote = null;
    let escaped = false;
    let topLevel = '';
    for (let i = start; i < clean.length; i += 1) {
      const ch = clean[i];
      if (quote) {
        if (depth === 1) topLevel += ch;
        if (escaped) {
          escaped = false;
        } else if (ch === '\\') {
          escaped = true;
        } else if (ch === quote) {
          quote = null;
        }
        continue;
      }
      if (ch === "'" || ch === '"' || ch === '`') {
        quote = ch;
        if (depth === 1) topLevel += ch;
        continue;
      }
      if (ch === '{') {
        depth += 1;
        continue;
      }
      if (ch === '}') {
        depth -= 1;
        if (depth === 0) {
          bodies.push(topLevel);
          break;
        }
        continue;
      }
      if (depth === 1) topLevel += ch;
    }
  }
  return bodies;
}

function walkFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, out);
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

function normalizePosix(p) {
  return p.replace(/\\/g, '/').replace(/^\.\//, '');
}

// 1. Validate root package.json & bidirectional sub-package manifest consistency.
const rootPkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
if (rootPkg?.pichamber?.apiVersion !== 1) {
  throw new Error('Root package.json must declare pichamber.apiVersion = 1.');
}
const declared = Array.isArray(rootPkg?.pi?.extensions) ? rootPkg.pi.extensions : [];
if (declared.length === 0) {
  throw new Error('Root package.json declares no pi.extensions entries.');
}
const rootEntrypointSet = new Set();
for (const rel of declared) {
  const full = path.resolve(rootDir, rel);
  if (!fs.existsSync(full)) {
    throw new Error(`Missing declared extension entrypoint: ${rel}`);
  }
  rootEntrypointSet.add(normalizePosix(path.relative(rootDir, full)));
}

const extensionsDir = path.join(rootDir, 'extensions');
const extDirs = fs.readdirSync(extensionsDir, { withFileTypes: true })
  .filter((d) => d.isDirectory())
  .map((d) => d.name)
  .sort();

const subEntrypointSet = new Set();
for (const dirName of extDirs) {
  const extRoot = path.join(extensionsDir, dirName);
  const pkgPath = path.join(extRoot, 'package.json');
  if (!fs.existsSync(pkgPath)) {
    throw new Error(`Missing sub-package manifest: extensions/${dirName}/package.json`);
  }
  const readmePath = path.join(extRoot, 'README.md');
  if (!fs.existsSync(readmePath) || fs.readFileSync(readmePath, 'utf8').trim().length === 0) {
    throw new Error(`Missing or empty per-extension README: extensions/${dirName}/README.md`);
  }
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  if (pkg.name !== dirName) {
    throw new Error(`extensions/${dirName}/package.json name must match folder name "${dirName}" (got "${pkg.name}").`);
  }
  if (pkg.type !== 'module') {
    throw new Error(`extensions/${dirName}/package.json must set "type": "module".`);
  }
  if (pkg?.pichamber?.apiVersion !== 1) {
    throw new Error(`extensions/${dirName}/package.json must declare pichamber.apiVersion = 1.`);
  }
  const keywords = Array.isArray(pkg.keywords) ? pkg.keywords : [];
  if (!keywords.includes('pi-package') || !keywords.includes('pichamber')) {
    throw new Error(`extensions/${dirName}/package.json keywords must include "pi-package" and "pichamber".`);
  }
  if (pkg?.repository?.directory !== `extensions/${dirName}`) {
    throw new Error(`extensions/${dirName}/package.json repository.directory must be "extensions/${dirName}".`);
  }
  const subExts = Array.isArray(pkg?.pi?.extensions) ? pkg.pi.extensions : [];
  if (subExts.length === 0) {
    throw new Error(`extensions/${dirName}/package.json declares no pi.extensions.`);
  }
  for (const rel of subExts) {
    const full = path.resolve(extRoot, rel);
    if (!fs.existsSync(full)) {
      throw new Error(`Missing entrypoint ${rel} declared in extensions/${dirName}/package.json`);
    }
    const fromRoot = normalizePosix(path.relative(rootDir, full));
    subEntrypointSet.add(fromRoot);
    if (!rootEntrypointSet.has(fromRoot)) {
      throw new Error(`Entrypoint ${fromRoot} from extensions/${dirName}/package.json is missing from root package.json pi.extensions.`);
    }
  }
}
for (const entry of rootEntrypointSet) {
  if (!subEntrypointSet.has(entry)) {
    throw new Error(`Root package.json pi.extensions entrypoint ${entry} is not declared by any sub-package package.json.`);
  }
}

// 2. Syntax-check all TypeScript source files (and ensure zero stray .js files under extensions/).
const allFiles = walkFiles(extensionsDir);
const strayJs = allFiles.filter((f) => /\.[cm]?js$/i.test(f));
if (strayJs.length > 0) {
  throw new Error(`Unexpected .js file(s) under extensions/ (all extensions are TypeScript .ts): ${strayJs.map((f) => normalizePosix(path.relative(rootDir, f))).join(', ')}`);
}
const sourceFiles = allFiles.filter((f) => /\.[cm]?ts$/i.test(f));
const nonTestSourceFiles = sourceFiles.filter((f) => !/\.test\.[cm]?ts$/i.test(f));
const testFiles = sourceFiles.filter((f) => /\.test\.[cm]?ts$/i.test(f)).sort();

for (const file of sourceFiles) {
  const res = spawnSync(process.execPath, ['--check', file], { stdio: 'inherit' });
  if (res.status !== 0) {
    process.exit(res.status ?? 1);
  }
}

// 3. Enforce zero `defaultValue` keys in non-test extension code and validate IDs/commands.
const seenPanelIds = new Map();
const seenControlIds = new Map();
const seenCommands = new Map();

for (const file of nonTestSourceFiles) {
  const rel = normalizePosix(path.relative(rootDir, file));
  const src = fs.readFileSync(file, 'utf8');

  if (/\bdefaultValue\s*:/.test(src)) {
    throw new Error(`Forbidden pichamber.form property "defaultValue" found in ${rel} (use "initial").`);
  }

  for (const m of src.matchAll(/\bexport\s+const\s+PANEL_ID\s*=\s*['"]([^'"]+)['"]/g)) {
    const id = m[1];
    if (!ID_PATTERN.test(id)) {
      throw new Error(`Invalid PANEL_ID "${id}" in ${rel} (must match ${ID_PATTERN}).`);
    }
    if (seenPanelIds.has(id)) {
      throw new Error(`Duplicate PANEL_ID "${id}" in ${rel} and ${seenPanelIds.get(id)}.`);
    }
    seenPanelIds.set(id, rel);
  }

  for (const m of src.matchAll(/\bexport\s+const\s+CONTROL_ID\s*=\s*['"]([^'"]+)['"]/g)) {
    const id = m[1];
    if (!CONTROL_ID_PATTERN.test(id)) {
      throw new Error(`Invalid CONTROL_ID "${id}" in ${rel} (must match ${CONTROL_ID_PATTERN}).`);
    }
    if (seenControlIds.has(id)) {
      throw new Error(`Duplicate CONTROL_ID "${id}" in ${rel} and ${seenControlIds.get(id)}.`);
    }
    seenControlIds.set(id, rel);
  }

  for (const m of src.matchAll(/\bpi\.registerCommand\s*\(\s*['"]([^'"]+)['"]/g)) {
    const cmd = m[1];
    if (!COMMAND_NAME_PATTERN.test(cmd)) {
      throw new Error(`Invalid command name "${cmd}" in ${rel} (must match ${COMMAND_NAME_PATTERN}).`);
    }
    if (seenCommands.has(cmd)) {
      throw new Error(`Duplicate command "${cmd}" registered in ${rel} and ${seenCommands.get(cmd)}.`);
    }
    seenCommands.set(cmd, rel);
  }

  for (const objSrc of extractControlTopLevelBodies(src)) {
    const iconMatch = /\bicon\s*:\s*['"]([^'"]+)['"]/.exec(objSrc);
    if (!iconMatch) {
      throw new Error(`pichamber.control() in ${rel} must specify an allowlisted icon (${[...ALLOWED_CONTROL_ICONS].join(', ')}) so narrow footers can compact cleanly.`);
    }
    if (!ALLOWED_CONTROL_ICONS.has(iconMatch[1])) {
      throw new Error(`Unsupported pichamber.control() icon "${iconMatch[1]}" in ${rel} (must be one of: ${[...ALLOWED_CONTROL_ICONS].join(', ')}).`);
    }
  }
}

if (seenPanelIds.size > MAX_RAIL_PANELS) {
  throw new Error(`Too many rail panels (${seenPanelIds.size} > ${MAX_RAIL_PANELS}): ${[...seenPanelIds.keys()].join(', ')}`);
}

// 4. Verify offline panel HTML files (zero external URLs, valid embedded script, < 256 KB worst-case payload).
const panelFiles = sourceFiles.filter((f) => /^panel-html\.[cm]?[jt]s$/i.test(path.basename(f))).sort();
for (const file of panelFiles) {
  const rel = normalizePosix(path.relative(rootDir, file));
  const src = fs.readFileSync(file, 'utf8');
  if (/https?:\/\//i.test(src)) {
    throw new Error(`External URL found in offline panel file: ${rel}`);
  }
  const mod = await import(pathToFileURL(file).href);
  const htmlExport = Object.entries(mod).find(([k, v]) => k.endsWith('_PANEL_HTML') && typeof v === 'string');
  if (!htmlExport) {
    throw new Error(`No *_PANEL_HTML string export found in ${rel}`);
  }
  const html = htmlExport[1];
  const scriptMatch = /<script>([\s\S]*?)<\/script>/.exec(html);
  if (!scriptMatch || !scriptMatch[1]) {
    throw new Error(`Missing embedded <script> block in ${rel}`);
  }
  try {
    // eslint-disable-next-line no-new-func
    new Function(scriptMatch[1]);
  } catch (err) {
    throw new Error(`Embedded panel script syntax error in ${rel}: ${err.message}`);
  }

  let worstData = {};
  if (typeof mod.compactPanelData === 'function') {
    worstData = mod.compactPanelData({
      enabled: true,
      reviewerModel: 'provider-b/model-x'.repeat(4),
      summary: 's'.repeat(2000),
      lastError: 'e'.repeat(2000),
      findings: Array.from({ length: 40 }, (_, i) => ({
        id: `f-${i}`,
        severity: 'critical',
        file: `src/${'nested/'.repeat(10)}file-${i}.js`,
        line: i + 1,
        title: 't'.repeat(400),
        detail: 'd'.repeat(6000),
        fix: 'x'.repeat(2000),
      })),
    });
  } else if (typeof mod.compactBakeoffPanelData === 'function') {
    worstData = mod.compactBakeoffPanelData({
      runId: 'worst',
      slug: 'worst-case',
      status: 'done',
      task: 't'.repeat(8000),
      verifyCmd: 'npm test',
      contenders: ['a', 'b'].map((slot) => ({
        slot,
        label: `Model ${slot.toUpperCase()}`,
        model: `prov-${slot}/model`,
        status: 'done',
        worktreeActive: true,
        text: 'summary '.repeat(5000),
        error: 'err '.repeat(1000),
        verify: { status: 'passed', exitCode: 0, durationMs: 500, output: 'log\n'.repeat(4000) },
        diff: {
          hasChanges: true,
          files: Array.from({ length: 40 }, (_, i) => ({ file: `file-${i}.js`, insertions: 100, deletions: 20 })),
          insertions: 4000,
          deletions: 800,
          text: '+const x = "escaped\\nquote";\n'.repeat(15_000),
        },
      })),
    });
  } else if (typeof mod.compactComparePanelData === 'function') {
    worstData = mod.compactComparePanelData({
      prompt: 'p'.repeat(20_000),
      parallel: true,
      running: false,
      results: Array.from({ length: 4 }, (_, i) => ({
        id: `model-${i}`,
        model: `provider-${i}/large-model-${i}`,
        status: 'done',
        text: 'const line = "escaped\\nquote";\n'.repeat(4000),
        error: 'e'.repeat(4000),
        totalMs: 5000,
        ttftMs: 120,
        outputTokens: 5000,
        tokPerSec: 80,
      })),
    });
  }

  const totalBytes = Buffer.byteLength(html, 'utf8') + Buffer.byteLength(JSON.stringify(worstData), 'utf8');
  if (totalBytes >= PANEL_MAX_BYTES) {
    throw new Error(`Worst-case panel payload for ${rel} is ${totalBytes} bytes (limit: ${PANEL_MAX_BYTES}).`);
  }
}

// 5. Verify shared lib/spawn.ts parity across all child-spawning extensions.
const spawnFiles = sourceFiles.filter((f) => /^spawn\.[cm]?[jt]s$/i.test(path.basename(f))).sort();
if (spawnFiles.length < 3) {
  throw new Error(`Expected at least 3 lib/spawn.ts files, found ${spawnFiles.length}.`);
}
let referenceSpawnCore = null;
let referenceSpawnPath = '';
for (const file of spawnFiles) {
  const rel = normalizePosix(path.relative(rootDir, file));
  const raw = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
  const startMarker = '// --- BEGIN SHARED SPAWN CORE ---';
  const endMarker = '// --- END SHARED SPAWN CORE ---';
  const startIdx = raw.indexOf(startMarker);
  const endIdx = raw.indexOf(endMarker);
  if (startIdx < 0 || endIdx < 0 || endIdx <= startIdx) {
    throw new Error(`Missing shared spawn core markers in ${rel}`);
  }
  const core = raw.slice(startIdx, endIdx + endMarker.length);
  if (/child\.killed\b/.test(core)) {
    throw new Error(`killProcessTree in ${rel} must not short-circuit on child.killed (breaks Windows taskkill /T cleanup).`);
  }
  if (referenceSpawnCore === null) {
    referenceSpawnCore = core;
    referenceSpawnPath = rel;
  } else if (core !== referenceSpawnCore) {
    throw new Error(`Shared spawn core drift detected between ${referenceSpawnPath} and ${rel}.`);
  }
}

console.log(
  `Syntax, manifest & contract checks passed (${declared.length} extensions, ${sourceFiles.length} TS/JS files, ${panelFiles.length} offline panels, ${spawnFiles.length} synced spawn cores, ${seenPanelIds.size} rail panels, ${seenCommands.size} commands).`,
);
if (checkOnly) process.exit(0);

const testRes = spawnSync(process.execPath, ['--test', ...testFiles], {
  cwd: rootDir,
  stdio: 'inherit',
});
process.exit(testRes.status ?? 1);
