#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';

export const FORBIDDEN = [
  /\bsk_live_[A-Za-z0-9]{16,}\b/,
  /\bsk-(?:proj|svcacct|ant-(?:api|admin)\d+|or-v\d+)-[A-Za-z0-9_-]{16,}\b/,
  /\bsk-[A-Za-z0-9]{32,}\b/,
  /\beyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/,
  /\bxapp-[A-Za-z0-9-]{10,}\b/,
  /\bnpm_[A-Za-z0-9]{20,}\b/,
  /\bglpat-[A-Za-z0-9_-]{20,}\b/,
  /\bAIza[0-9A-Za-z_-]{35}\b/,
  /BEGIN (?:RSA |OPENSSH |EC |ENCRYPTED )?PRIVATE KEY/,
  /\b[a-z0-9]+[_-]?service[_-]?role\b/i,
];

const TERM_PATTERNS = [
  /(\.[a-z0-9_-]{2,63})(?![a-z0-9_-])/gi,
  /([a-z0-9_][a-z0-9_-]+)/gi,
  // Check overlapping dotted pairs without rescanning every suffix of long words.
  /(?<![a-z0-9])(?=([a-z0-9]+\.[a-z0-9]+))/gi,
];
const SKIP_DIRS = new Set(['node_modules', '.git']);
const EXACT_FAKE = new Set([
  'test-token',
  'secret-token',
  'hermes-profile-token',
  'fresh-token',
  'e2e-token',
  'fake-secret',
  '<token>',
  'tenant-a-token',
  'tenant-b-token',
  'idem-token',
  'race-token',
]);

export function findSecretHits(text, { terms, fingerprints } = {}) {
  if (typeof text !== 'string' || text.length === 0) return [];
  const hits = [];
  for (const re of FORBIDDEN) {
    const match = text.match(re);
    if (!match) continue;
    if (EXACT_FAKE.has(match[0])) continue;
    hits.push({ value: match[0], pattern: String(re) });
  }
  if (!terms?.size && !fingerprints?.size) return hits;
  const fingerprint = (value) => createHash('sha256').update(value).digest('hex').slice(0, 16);
  const restricted = (value) => {
    const lower = value.toLowerCase();
    return terms?.has(lower) || (fingerprints?.size && fingerprints.has(fingerprint(lower)));
  };
  const disclosureText = text.replace(/\b(?:sha512-[a-z0-9+/]{86}==|sha256-[a-z0-9+/]{43}=)/gi, ' ');
  const exact = new Set(terms);
  if (/[a-f0-9]{16}/i.test(disclosureText)) {
    for (const hash of fingerprints ?? []) exact.add(hash);
    for (const term of terms ?? []) exact.add(fingerprint(term));
  }
  for (const [token] of disclosureText.matchAll(/[a-z0-9_.-]{2,}/gi)) {
    const candidates = new Set();
    for (const pattern of TERM_PATTERNS) {
      for (const [, value] of token.matchAll(pattern)) candidates.add(value);
    }
    const spaced = token.replace(/(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/g, ' ');
    const words = spaced.split(/[-_.\s]+/).filter(Boolean);
    for (let i = 0; i < words.length; i++) {
      for (let n = 2; n <= 4 && i + n <= words.length; n++) {
        const parts = words.slice(i, i + n);
        for (const sep of ['-', '_', '.', '']) candidates.add(parts.join(sep));
      }
    }
    for (const variant of new Set([token, spaced])) {
      for (const [part] of variant.matchAll(/[a-z0-9]{3,}/gi)) candidates.add(part);
      for (const [part] of variant.matchAll(/(?<![a-z0-9])_[a-z0-9]+/gi)) candidates.add(part);
      // ponytail: bounded pairs and triples, extend if longer compound terms are added.
      for (const [, pair, tail] of variant.matchAll(/(?:^|[-_.\s])(?=([a-z0-9]+[-_][a-z0-9]+)([-_][a-z0-9]+)?)/gi)) {
        candidates.add(pair);
        if (tail) candidates.add(pair + tail);
      }
    }
    for (const value of candidates) {
      if (!restricted(value)) continue;
      exact.delete(value.toLowerCase());
      hits.push({ value, pattern: 'disclosure: restricted term' });
    }
  }
  const lower = disclosureText.toLowerCase();
  for (const term of exact) {
    if (!term) continue;
    const literalHash = /^[a-f0-9]{16}$/.test(term);
    // Short words and dot suffixes must not match longer identifiers.
    const word = term.length < 3 || term.startsWith('.') ? /[a-z0-9_-]/ : /[a-z0-9]/;
    for (let i = lower.indexOf(term); i !== -1; i = lower.indexOf(term, i + 1)) {
      if (!literalHash && word.test(term[0]) && word.test(lower.charAt(i - 1))) continue;
      if (!literalHash && word.test(term.at(-1)) && word.test(lower.charAt(i + term.length))) continue;
      hits.push({ value: disclosureText.slice(i, i + term.length), pattern: 'disclosure: restricted term' });
      break;
    }
  }
  for (const pattern of [
    /(?<![a-z0-9])([a-z]{2,5})-\d{3,5}(?![a-z0-9])/gi,
    /(?<![a-z0-9])([a-z]{2,5})-[a-z]{2,6}-\d{3,5}(?![a-z0-9])/gi,
  ]) {
    for (const [ticket, prefix] of disclosureText.matchAll(pattern)) {
      if (restricted(prefix)) hits.push({ value: ticket, pattern: 'disclosure: ticket ID' });
    }
  }
  return hits;
}

function walk(dir, out = [], isRoot = true) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name) || (isRoot && ['coverage', 'dist'].includes(entry.name))) continue;
      walk(path, out, false);
    } else if (entry.isFile() || entry.isSymbolicLink()) out.push({ path, symlink: entry.isSymbolicLink() });
  }
  return out;
}

export function scanTree(root, options) {
  const hits = [];
  for (const { path, symlink } of walk(root)) {
    const label = relative(root, path).replaceAll('\\', '/');
    hits.push(...scanBuffer(label, symlink ? readlinkSync(path) : readFileSync(path), options));
  }
  return hits;
}

export function scanPackFiles(root, options) {
  const windows = process.platform === 'win32';
  const failure = new Error('npm pack scan failed.');
  let directory;
  try {
    const temp = realpathSync(tmpdir());
    if ((temp + sep).startsWith(realpathSync(root) + sep)) throw failure;
    directory = mkdtempSync(join(temp, 'scan-pack-'));
    const args = ['pack', '--json', '--ignore-scripts', '--workspaces=false', '--dry-run=false', '--pack-destination', directory];
    const output = execFileSync(windows ? 'npm.cmd' : 'npm', args, {
      cwd: root, encoding: 'utf8', shell: windows, stdio: ['ignore', 'pipe', 'pipe'],
    });
    const parsed = JSON.parse(output);
    const packages = Array.isArray(parsed) ? parsed : [parsed];
    const rootPkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
    const [packed] = packages;
    if (packages.length !== 1 || !rootPkg?.name || !rootPkg.version ||
        packed?.name !== rootPkg.name || packed.version !== rootPkg.version) throw failure;
    const files = readdirSync(directory, { withFileTypes: true });
    if (files.length !== 1 || !files[0].isFile() || files[0].name !== packed.filename ||
        !packed.filename.endsWith('.tgz')) throw failure;
    const tar = gunzipSync(readFileSync(join(directory, packed.filename)));
    if (!tar.length || tar.length % 512) throw failure;
    const hits = new Set();
    for (let offset = 0; offset < tar.length;) {
      const header = tar.subarray(offset, offset + 512);
      offset += 512;
      if (header.every((byte) => byte === 0)) continue;
      const field = (start, end) => header.toString('utf8', start, end).split('\0', 1)[0];
      const octal = field(124, 136).trim();
      if (!/^[0-7]+$/.test(octal)) throw failure;
      const size = parseInt(octal, 8);
      if (offset + size > tar.length) throw failure;
      const name = [field(345, 500), field(0, 100)].filter(Boolean).join('/');
      const link = field(157, 257);
      // ponytail: scan GNU and pax records as separate payloads, resolve overrides for per-entry labels.
      for (const bytes of [name, link, tar.subarray(offset, offset + size)]) {
        for (const hit of scanBuffer('npm pack', bytes, options)) hits.add(hit);
      }
      offset += Math.ceil(size / 512) * 512;
    }
    return [...hits];
  } catch (error) {
    if (Number.isInteger(error?.status)) throw new Error(`npm pack failed (${error.status}).`);
    throw failure;
  } finally {
    if (directory) {
      try { rmSync(directory, { recursive: true, force: true }); } catch { throw failure; }
    }
  }
}

export function scanBuffer(label, buffer, options) {
  let bytes = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  if (bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) {
    try { bytes = gunzipSync(bytes); } catch { /* scan compressed bytes if gunzip fails */ }
  }
  const pathHits = findSecretHits(label, options);
  const safeLabel = pathHits.length ? '[redacted path]' : label;
  const texts = [bytes.toString('latin1')];
  const bom = bytes.length >= 2 && bytes.readUInt16BE(0);
  if (bom === 0xfffe || bom === 0xfeff || bytes.includes(0)) {
    texts.push(bytes.toString('utf16le'), new TextDecoder('utf-16be').decode(bytes));
  }
  const hits = pathHits.concat(texts.flatMap((text) => findSecretHits(text, options)));
  return [...new Set(hits.map((hit) => `${safeLabel}: ${hit.pattern}`))];
}

export function report(hits, stream = process.stderr) {
  if (hits.length) {
    stream.write(`secret-scan FAIL\n${hits.join('\n')}\n`);
    return 1;
  }
  process.stdout.write('secret-scan PASS\n');
  return 0;
}

const invoked = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invoked) {
  try {
    const root = realpathSync(resolve(import.meta.dirname, '..'));
    const file = process.env.DISCLOSURE_DENYLIST_FILE;
    const options = { terms: new Set(), fingerprints: new Set() };
    if (file !== undefined) {
      const path = realpathSync(file);
      if (path.startsWith(root + sep) || !statSync(path).isFile()) throw new Error('Invalid deny-list.');
      const text = new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(path));
      for (const line of text.split('\n')) {
        const term = line.trim().toLowerCase();
        if (!term || term.startsWith('#')) continue;
        if (/^[a-f0-9]{16}$/.test(term)) options.fingerprints.add(term);
        options.terms.add(term);
      }
      if (!options.terms.size && !options.fingerprints.size) throw new Error('Empty deny-list.');
    }
    process.exitCode = report([...scanTree(root, options), ...scanPackFiles(root, options)]);
  } catch {
    process.stderr.write('secret-scan FAIL\nscanner error\n');
    process.exit(1);
  }
}
