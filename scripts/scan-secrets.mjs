#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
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

const TERMS = new Set([
  '9d3508a8484ee252', '657ab771176f7258', '4d7594e57f7d03f3', 'c9337906e10f4f0d',
  '0d857f8cf2d76abb', '503faf659bb0f4f3', '4ae5385e57469c62', '561cb7fae9dc47c2',
  '19e6c3ef459f2ffb', 'd7499bbe2ccfee41', 'd940b56413af5848', 'e30d23049c0ea9ff',
  '6cb784e0f985cba2', 'ce0e4304b56943bd', '999e2d2bcd690e4d', '28bec65567c5c658',
  'aa30f8d98fb04747', 'fb27d3cb1bc845c7', 'fd30764f345bffaa', 'a486e823ce80f8aa',
  '83c21c407bf67ecf', '34294d604ee08a0b', 'ce9ade5cb105d1f6', 'aa105eae7db87d85',
  '91324c45374f5237', '63a92249b5d0ad66',
]);
const TICKET_PREFIX = new Set(['ec3c161597b11999']);
const TERM_PATTERNS = [
  /(\.[a-z0-9_-]{2,63})(?![a-z0-9_-])/gi,
  /([a-z0-9_][a-z0-9_-]+)/gi,
  // Check overlapping dotted pairs without rescanning every suffix of long words.
  /(?<![a-z0-9])(?=([a-z0-9]+\.[a-z0-9]+))/gi,
];
const SKIP_DIRS = new Set(['node_modules', '.git', 'coverage', 'dist']);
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

function fingerprint(token) {
  return createHash('sha256').update(token.toLowerCase()).digest('hex').slice(0, 16);
}

export function findSecretHits(text, { terms = TERMS, ticketPrefixes = TICKET_PREFIX } = {}) {
  if (typeof text !== 'string' || text.length === 0) return [];
  const hits = [];
  for (const re of FORBIDDEN) {
    const match = text.match(re);
    if (!match) continue;
    if (EXACT_FAKE.has(match[0])) continue;
    hits.push({ value: match[0], pattern: String(re) });
  }
  const disclosureText = text.replace(/\b(?:sha512-[a-z0-9+/]{86}==|sha256-[a-z0-9+/]{43}=)/gi, ' ');
  for (const pattern of TERM_PATTERNS) {
    for (const [, token] of disclosureText.matchAll(pattern)) {
      const candidates = new Set([token]);
      // TERM_PATTERNS already visits both sides of dots as separate identifiers.
      if (!token.includes('.')) {
        for (const part of token.split(/[-_.\s]+/)) {
          if (part.length < 3) continue;
          candidates.add(part);
          for (const word of part.split(/(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/)) {
            if (word.length >= 3) candidates.add(word);
          }
        }
        // ponytail: bounded pairs and triples, extend if longer compound terms are added.
        for (const [, pair, tail] of token.matchAll(/(?:^|[-_])(?=([a-z0-9]+[-_][a-z0-9]+)([-_][a-z0-9]+)?)/gi)) {
          candidates.add(pair);
          if (tail) candidates.add(pair + tail);
        }
      }
      for (const value of candidates) {
        if (terms.has(fingerprint(value))) hits.push({ value, pattern: 'disclosure: restricted term' });
      }
    }
  }
  for (const pattern of [
    /(?<![a-z0-9])([a-z]{2,5})-\d{3,5}(?![a-z0-9])/gi,
    /(?<![a-z0-9])([a-z]{2,5})-[a-z]{2,6}-\d{3,5}(?![a-z0-9])/gi,
  ]) {
    for (const [ticket, prefix] of disclosureText.matchAll(pattern)) {
      if (ticketPrefixes.has(fingerprint(prefix))) hits.push({ value: ticket, pattern: 'disclosure: ticket ID' });
    }
  }
  return hits;
}

function walk(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) walk(path, out);
    else if (entry.isFile()) out.push(path);
  }
  return out;
}

export function scanTree(root, options) {
  const hits = [];
  for (const path of walk(root)) {
    const label = relative(root, path).replaceAll('\\', '/');
    hits.push(...scanBuffer(label, readFileSync(path), options));
  }
  return hits;
}

export function scanPackFiles(root, options) {
  const windows = process.platform === 'win32';
  const failure = new Error('npm pack scan failed.');
  let output, packages, rootPkg;
  try {
    output = execFileSync(windows ? 'npm.cmd' : 'npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], {
      cwd: root, encoding: 'utf8', shell: windows, stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    // execFileSync includes npm stderr in the thrown error even when piped.
    if (Number.isInteger(error?.status)) throw new Error(`npm pack failed (${error.status}).`);
    throw failure;
  }
  try {
    const parsed = JSON.parse(output);
    packages = Array.isArray(parsed) ? parsed : [parsed];
    rootPkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  } catch { throw failure; }
  if (packages.length !== 1) throw new Error('Expected exactly one package from npm pack.');
  if (!rootPkg?.name || !rootPkg.version ||
      packages[0]?.name !== rootPkg.name || packages[0].version !== rootPkg.version) throw failure;
  const { files } = packages[0];
  if (!Array.isArray(files) || !files.length) throw new Error('npm pack returned no files.');
  const hits = [];
  try {
    for (const { path } of files) {
      hits.push(...scanBuffer(path, readFileSync(join(root, path)), options));
    }
  } catch { throw failure; }
  return hits;
}

export function scanBuffer(label, buffer, options) {
  let bytes = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  if (bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) {
    try { bytes = gunzipSync(bytes); } catch { /* scan compressed bytes if gunzip fails */ }
  }
  const pathHits = findSecretHits(label, options);
  const safeLabel = pathHits.length ? '[redacted path]' : label;
  return [
    ...pathHits.map((hit) => `${safeLabel}: ${hit.pattern}`),
    ...findSecretHits(bytes.toString('latin1'), options).map((hit) => `${safeLabel}: ${hit.pattern}`),
  ];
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
  const root = resolve(import.meta.dirname, '..');
  process.exitCode = report([...scanTree(root), ...scanPackFiles(root)]);
}
