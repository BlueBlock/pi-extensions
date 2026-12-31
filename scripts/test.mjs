#!/usr/bin/env node
/**
 * Cross-platform syntax check, manifest check, offline-asset check, and unit
 * test runner for all extensions under ./extensions/. Zero external deps.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const checkOnly = process.argv.includes('--check-only');

function walkFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, out);
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

const rootPkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
const declared = Array.isArray(rootPkg?.pi?.extensions) ? rootPkg.pi.extensions : [];
if (declared.length === 0) {
  throw new Error('Root package.json declares no pi.extensions entries.');
}
for (const rel of declared) {
  const full = path.resolve(rootDir, rel);
  if (!fs.existsSync(full)) {
    throw new Error(`Missing declared extension entrypoint: ${rel}`);
  }
}

const allFiles = walkFiles(path.join(rootDir, 'extensions'));
const jsFiles = allFiles.filter((f) => /\.[cm]?js$/i.test(f));
const testFiles = jsFiles.filter((f) => /\.test\.[cm]?js$/i.test(f)).sort();

for (const file of jsFiles) {
  const res = spawnSync(process.execPath, ['--check', file], { stdio: 'inherit' });
  if (res.status !== 0) {
    process.exit(res.status ?? 1);
  }
}

// Verify offline panel HTML files never reference external HTTP(S) CDNs.
const panelFiles = jsFiles.filter((f) => path.basename(f) === 'panel-html.js');
for (const file of panelFiles) {
  const src = fs.readFileSync(file, 'utf8');
  if (/https?:\/\//i.test(src)) {
    throw new Error(`External URL found in offline panel file: ${path.relative(rootDir, file)}`);
  }
}

console.log(`Syntax & manifest checks passed (${declared.length} extensions, ${jsFiles.length} JS files, ${panelFiles.length} offline panels).`);
if (checkOnly) process.exit(0);

const testRes = spawnSync(process.execPath, ['--test', ...testFiles], {
  cwd: rootDir,
  stdio: 'inherit',
});
process.exit(testRes.status ?? 1);
