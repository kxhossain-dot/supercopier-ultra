'use strict';
// Dependency-free syntax check of every JS file in the repo (used by CI).
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const skip = new Set(['node_modules', 'dist', '.git']);
let failed = 0;
let count = 0;

(function walk(dir) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (skip.has(ent.name)) continue;
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) walk(p);
    else if (p.endsWith('.js')) {
      count++;
      try {
        execFileSync(process.execPath, ['--check', p], { stdio: 'pipe' });
      } catch (e) {
        failed++;
        console.error(`Syntax error in ${path.relative(root, p)}\n${e.stderr}`);
      }
    }
  }
})(root);

console.log(`Checked ${count} files, ${failed} with errors.`);
process.exit(failed ? 1 : 0);
