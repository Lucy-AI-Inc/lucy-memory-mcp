import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { findSecretHits, scanBuffer, scanPackFiles, scanTree } from '../../scripts/scan-secrets.mjs';
import { gzipSync } from 'node:zlib';
import {
  sampleAiKeyB,
  sampleCloudAccessKey,
  sampleRepoToken,
  sampleJwt,
  sampleRouterKey,
  samplePem,
  sampleChatAppToken,
  samplePaymentLiveKey,
  sampleServiceRoleKeys,
} from '../safety/secret-samples.mjs';

test('repository scanner fails on real-looking secrets even under tests/ and fixtures/', () => {
  const root = mkdtempSync(join(tmpdir(), 'lucy-scan-root-'));
  try {
    const testsDir = join(root, 'tests', 'nested');
    const fixturesDir = join(root, 'fixtures');
    mkdirSync(testsDir, { recursive: true });
    mkdirSync(fixturesDir, { recursive: true });
    writeFileSync(join(testsDir, 'access-key.txt'), sampleCloudAccessKey());
    writeFileSync(join(testsDir, 'repo-token.txt'), sampleRepoToken());
    writeFileSync(join(fixturesDir, 'jwt.txt'), sampleJwt());
    writeFileSync(join(fixturesDir, 'pem.txt'), samplePem());
    writeFileSync(join(testsDir, 'live-key.txt'), samplePaymentLiveKey());
    writeFileSync(join(fixturesDir, 'role-key.txt'), sampleServiceRoleKeys()[0]);
    const hits = scanTree(root);
    assert.ok(hits.some((hit) => hit.includes('tests/nested/access-key.txt')));
    assert.ok(hits.some((hit) => hit.includes('tests/nested/repo-token.txt')));
    assert.ok(hits.some((hit) => hit.includes('fixtures/jwt.txt')));
    assert.ok(hits.some((hit) => hit.includes('fixtures/pem.txt')));
    assert.ok(hits.some((hit) => hit.includes('tests/nested/live-key.txt')));
    assert.ok(hits.some((hit) => hit.includes('fixtures/role-key.txt')));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('repository scanner covers every tracked-style file extension and large files', () => {
  const root = mkdtempSync(join(tmpdir(), 'lucy-scan-all-files-'));
  try {
    const fineGrainedRepoToken = `github_${'pat_'}${'A'.repeat(30)}`;
    const chatToken = `xox${'b-'}${'A'.repeat(24)}`;
    mkdirSync(join(root, 'evidence'), { recursive: true });
    writeFileSync(join(root, 'evidence', 'runtime.log'), fineGrainedRepoToken);
    writeFileSync(join(root, 'script.py'), chatToken);
    writeFileSync(join(root, 'config.toml'), `${'x'.repeat(2_100_000)}\n${sampleCloudAccessKey()}`);
    const hits = scanTree(root);
    assert.ok(hits.some((hit) => hit.includes('evidence/runtime.log')));
    assert.ok(hits.some((hit) => hit.includes('script.py')));
    assert.ok(hits.some((hit) => hit.includes('config.toml')));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('constructed samples match scanner signatures while ordinary text does not', () => {
  assert.ok(findSecretHits(sampleCloudAccessKey()).length > 0);
  assert.ok(findSecretHits(sampleRepoToken()).length > 0);
  assert.ok(findSecretHits(sampleJwt()).length > 0);
  assert.ok(findSecretHits(samplePem()).length > 0);
  assert.ok(findSecretHits(samplePaymentLiveKey()).length > 0);
  for (const key of sampleServiceRoleKeys()) {
    assert.ok(findSecretHits(key).length > 0, key);
    assert.ok(findSecretHits(key.toUpperCase()).length > 0, key);
  }
  assert.ok(findSecretHits(`sk-${'proj-'}${'A'.repeat(24)}`).length > 0);
  assert.ok(findSecretHits(`github_${'pat_'}${'A'.repeat(30)}`).length > 0);
  assert.ok(findSecretHits(`xox${'b-'}${'A'.repeat(24)}`).length > 0);
  assert.ok(findSecretHits(`npm_${'A'.repeat(24)}`).length > 0);
  assert.ok(findSecretHits(sampleAiKeyB()).length > 0);
  assert.ok(findSecretHits(sampleRouterKey()).length > 0);
  assert.ok(findSecretHits(sampleChatAppToken()).length > 0);
  for (const separator of ['-', '_']) {
    assert.equal(findSecretHits(['service', 'role'].join(separator)).length, 0);
  }
  assert.equal(findSecretHits('Always cite Lucy IDs').length, 0);
  assert.equal(findSecretHits('test-token').length, 0);
});

const restrictedTerm = String.fromCharCode(118, 101, 114, 99, 101, 108);
const ticketPrefix = String.fromCharCode(76, 117, 67);

test('disclosure scan matches exact terms and bounded ticket IDs case-insensitively', () => {
  const dotted = String.fromCharCode(46, 110, 101, 120, 116);
  for (const text of [restrictedTerm, `(${restrictedTerm.toUpperCase()})`, `${dotted}/file`,
    `${ticketPrefix}-123`, `see ${ticketPrefix}-12345!`]) {
    assert.equal(findSecretHits(text).length, 1);
  }
  for (const text of ['ordinary text and package metadata', `other-${restrictedTerm}`, `${restrictedTerm}.test`,
    `${ticketPrefix}-12`, `${ticketPrefix}-123456`, 'DOC-123', `sha512-aa${restrictedTerm}BB==`]) {
    assert.deepEqual(findSecretHits(text), []);
  }
});

test('pack scan checks included paths and contents even outside the tree scan', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'lucy-scan-pack-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'scan-test', version: '1.0.0', files: ['dist'] }));
  writeFileSync(join(root, 'excluded.txt'), restrictedTerm);
  const dist = join(root, 'dist');
  mkdirSync(dist);
  writeFileSync(join(dist, 'notes.txt'), 'public notes');
  assert.deepEqual(scanPackFiles(root), []);

  writeFileSync(join(dist, restrictedTerm), 'public notes');
  writeFileSync(join(dist, 'notes.txt'), `${ticketPrefix}-123`);
  writeFileSync(join(dist, 'key.txt'), sampleCloudAccessKey());
  const hits = scanPackFiles(root);
  assert.equal(hits.length, 3);
  assert.ok(hits.some((hit) => hit.includes('notes.txt')));
  assert.ok(hits.some((hit) => hit.includes('key.txt')));
  assert.ok(hits.every((hit) => !hit.includes(restrictedTerm)));
});

test('gzipped archive scan decompresses and detects planted credentials', () => {
  const raw = Buffer.from(`note\n${sampleCloudAccessKey()}\n`, 'utf8');
  assert.ok(scanBuffer('raw', raw).length > 0);
  const gzipped = gzipSync(raw);
  assert.equal(findSecretHits(gzipped.toString('latin1')).length, 0);
  const hits = scanBuffer('planted.tgz', gzipped);
  assert.ok(hits.some((hit) => hit.includes('planted.tgz')));
});
