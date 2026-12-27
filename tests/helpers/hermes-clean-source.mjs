import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPOSITORY = 'https://github.com/Lucy-AI-Inc/lucy-memory-mcp.git';
const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
let sourceRoot;

/** Pin the package under test in a clean fixture, including uncommitted runtime changes. */
export function cleanHermesSource() {
  if (sourceRoot) return join(sourceRoot, 'src/mcp/bin.mjs');
  sourceRoot = mkdtempSync(join(tmpdir(), 'lucy-hermes-clean-source-'));
  for (const path of ['src', 'schemas', 'contracts', 'scripts/lib', '.github/skills/lucy-memory-first', '.gitignore', 'package.json', 'package-lock.json', 'node_modules']) {
    cpSync(join(root, path), join(sourceRoot, path), { recursive: true });
  }
  execFileSync('git', ['init'], { cwd: sourceRoot, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.test'], { cwd: sourceRoot });
  execFileSync('git', ['config', 'user.name', 'Hermes fixture'], { cwd: sourceRoot });
  execFileSync('git', ['add', '-A'], { cwd: sourceRoot });
  execFileSync('git', ['commit', '-m', 'fixture'], { cwd: sourceRoot, stdio: 'ignore' });
  execFileSync('git', ['remote', 'add', 'origin', REPOSITORY], { cwd: sourceRoot });
  process.once('exit', () => rmSync(sourceRoot, { recursive: true, force: true }));
  return join(sourceRoot, 'src/mcp/bin.mjs');
}

export function cleanHermesSourceGitSha() {
  cleanHermesSource();
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: sourceRoot, encoding: 'utf8' }).trim();
}
