import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const root = fileURLToPath(new URL('../', import.meta.url));

async function sourceFiles(directory, recursive = true) {
  const entries = await readdir(directory, { withFileTypes: true });
  const groups = await Promise.all(entries.map(async (entry) => {
    const filename = path.join(directory, entry.name);
    if (recursive && entry.isDirectory()) return sourceFiles(filename);
    if (entry.isFile() && /\.(?:mjs|cjs|js)$/.test(entry.name)) return [filename];
    return [];
  }));
  return groups.flat();
}

// Explicit source roots keep dependencies, downloaded data, and artifacts out.
const files = [
  ...await sourceFiles(root, false),
  ...await sourceFiles(path.join(root, 'backend')),
  ...await sourceFiles(path.join(root, 'public')),
  ...await sourceFiles(path.join(root, 'scripts')),
  ...await sourceFiles(path.join(root, 'tests')),
].sort();

const failures = files.reduce((count, filename) => {
  const result = spawnSync(process.execPath, ['--check', filename], { encoding: 'utf8' });
  if (result.status === 0) return count;
  process.stderr.write(`${path.relative(root, filename)}\n`);
  process.stderr.write(`${result.error?.message || result.stderr || result.stdout}\n`);
  return count + 1;
}, 0);
process.stdout.write(`Syntax checked ${files.length} JavaScript files; ${failures} failures.\n`);
if (failures) process.exitCode = 1;
