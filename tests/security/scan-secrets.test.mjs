import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdtempSync, mkdirSync, symlinkSync, writeFileSync, rmSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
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

test('CLI scanner errors exit without exposing filesystem paths or a stack trace', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'lucy-scan-cli-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'scripts'));
  const cli = join(root, 'scripts', 'scan-secrets.mjs');
  copyFileSync(new URL('../../scripts/scan-secrets.mjs', import.meta.url), cli);
  const link = join(root, 'scan.mjs');
  symlinkSync(cli, link);
  for (const entry of [cli, link]) {
    const result = childProcess.spawnSync(process.execPath, [entry], { encoding: 'utf8', env: { PATH: '' } });
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.equal(result.stderr, 'secret-scan FAIL\nscanner error\n');
  }
});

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

const restrictedTerm = 'synthetic_internal_term';
const synthetic = {
  terms: new Set([restrictedTerm, '.syntheticdot', 'synthetic.ext', '_synthetic', 'syn']),
};

test('CLI uses an optional external deny-list for both tree and pack scans and fails closed', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'scan-list-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, 'repo');
  mkdirSync(join(root, 'scripts'), { recursive: true });
  const cli = join(root, 'scripts', 'scan-secrets.mjs');
  copyFileSync(new URL('../../scripts/scan-secrets.mjs', import.meta.url), cli);
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'scan-test', version: '1.0.0', files: ['dist'] }));
  const notes = join(root, 'notes.txt');
  writeFileSync(notes, 'syntheticInternalTerm');
  mkdirSync(join(root, 'dist'));
  writeFileSync(join(root, 'dist', 'notes.txt'), 'SYNTHETICLEGACY');
  const run = (file) => childProcess.spawnSync(process.execPath, [cli], {
    encoding: 'utf8', env: { ...process.env, DISCLOSURE_DENYLIST_FILE: file, npm_config_dry_run: 'true' },
  });
  assert.equal(run().status, 0);
  const list = join(dir, 'list');
  const link = join(dir, 'link');
  symlinkSync(notes, link);
  writeFileSync(list, '\n # comment\n');
  for (const file of ['', join(dir, 'missing'), notes, link, list]) {
    const result = run(file);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.equal(result.stderr, 'secret-scan FAIL\nscanner error\n');
  }
  const legacy = createHash('sha256').update('syntheticlegacy').digest('hex').slice(0, 16);
  writeFileSync(list, `# comment\r\n\n ${restrictedTerm.toUpperCase()} \r\n${legacy.toUpperCase()}\n`);
  const result = run(list);
  assert.equal(result.status, 1);
  assert.equal(result.stderr, 'secret-scan FAIL\nnotes.txt: disclosure: restricted term\nnpm pack: disclosure: restricted term\n');

  writeFileSync(notes, createHash('sha256').update(legacy).digest('hex').slice(0, 16));
  writeFileSync(list, legacy);
  assert.equal(run(list).stderr, result.stderr);

  writeFileSync(notes, 'see #123');
  writeFileSync(join(root, 'dist', 'notes.txt'), 'mySyntheticTerm_extKey');
  writeFileSync(list, '# comment\r\\#123\rsyntheticterm.ext\r');
  assert.equal(run(list).stderr, result.stderr);
});

test('literal fingerprints of legacy and plaintext terms are restricted and redacted', () => {
  const hash = createHash('sha256').update(restrictedTerm).digest('hex').slice(0, 16);
  for (const options of [synthetic, { fingerprints: new Set([hash]) }]) {
    assert.deepEqual(scanBuffer('notes', `"${hash.toUpperCase()}"`, options), ['notes: disclosure: restricted term']);
    assert.deepEqual(scanBuffer(`prefix${hash}.txt`, '', options), ['[redacted path]: disclosure: restricted term']);
  }
});

test('disclosure scan matches exact terms and bounded ticket IDs case-insensitively', () => {
  for (const text of [restrictedTerm, 'environment.SYNTHETIC_INTERNAL_TERM', `(${restrictedTerm}.)`,
    `${restrictedTerm}.test`, '.syntheticdot/file', 'file.syntheticdot/', 'lib.synthetic.ext', '_synthetic:',
    `other-${restrictedTerm}`, 'SYN']) {
    assert.equal(findSecretHits(text, synthetic).length, 1, text);
  }
  for (const text of ['ordinary text and package metadata', '.syntheticdot-extra', 'syntheticdot']) {
    assert.deepEqual(findSecretHits(text, synthetic), [], text);
  }
  const tickets = (text) => findSecretHits(text, synthetic).filter((hit) => hit.pattern === 'disclosure: ticket ID');
  for (const text of ['SYN-123', 'see SYN-12345!', 'sYn-456', 'SYN-TEST-123',
    'fix-SYN-123.md', 'test_SYN-123_case', 'fix-SYN-TEST-123_case']) {
    assert.equal(tickets(text).length, 1, text);
  }
  for (const text of ['SYN-12', 'SYN-123456', 'xSYN-123', 'SYN-123a', 'DOC-123', 'DOC-TEST-123']) {
    assert.deepEqual(tickets(text), [], text);
  }
});

test('disclosure scan checks identifier segments but skips base64 integrity strings', () => {
  const options = { terms: new Set(['synthetic', 'my']) };
  for (const text of ['other-synthetic_term', 'MY_SYNTHETIC_TERM_KEY', 'deploy-synthetic.mjs',
    'mySyntheticTerm', 'HTTPSyntheticTerm', 'other-synthetic-term']) {
    assert.equal(findSecretHits(text, options).length, 1, text);
  }
  for (const term of ['synthetic-term', 'synthetic_term']) {
    assert.equal(findSecretHits(`other-${term}_key`, { terms: new Set([term]) }).length, 1);
  }
  for (const text of ['ordinary text', 'MY_PUBLIC_KEY', 'deploy-syntheticdata.mjs',
    `sha512-synthetic+${'A'.repeat(66)}/synthetic==`, `sha256-synthetic+${'A'.repeat(33)}=`,
    `sha256-mySyntheticTerm${'A'.repeat(28)}=`]) {
    assert.deepEqual(findSecretHits(text, options), [], text);
  }
});

test('plaintext terms ignore mixed separators only within identifier boundaries', () => {
  const options = { terms: new Set(['syntheticterm.ext']) };
  for (const text of ['mySyntheticTerm_extKey', 'mySynthetic/Term-extKey', 'synthetictermext']) {
    assert.deepEqual(scanBuffer('notes', text, options), ['notes: disclosure: restricted term']);
    assert.deepEqual(scanBuffer(`lib/${text}.js`, '', options), ['[redacted path]: disclosure: restricted term']);
  }
  for (const text of ['syntheticterm ext', 'syntheticterm\next', 'mysyntheticterm_ext', 'syntheticterm_extkey']) {
    assert.deepEqual(findSecretHits(text, options), []);
  }
});

test('mixed identifier boundaries detect restricted compounds in contents and redact paths', () => {
  for (const [term, text] of [
    ['.synthetic.dot-name', '.synthetic.dot-name'], ['_synthetic.dot-name', '_synthetic.dot-name'],
    ['/synthetic/path.ext', 'dir/synthetic/path.ext'],
    ['.synthetic/a_b-c.d/e_f-g.h', 'dir/.synthetic/a_b-c.d/e_f-g.h'],
    ['zinnia-form.example', 'Zinnia-Form.Example'], ['zinnia-org/example-repo', 'zinnia-org/EXAMPLE-repo'],
    ['zinnia-form.example', 'myZinnia-form.exampleKey'], ['zinnia-org/example-repo', 'myZinnia-org/example-repoKey'],
    ['zinnia-form.example', 'myZinniaFormExampleKey'], ['zinnia-form.example', 'myZinnia.form_exampleKey'],
    ['zinnia-form.example', 'myZinnia_formExampleKey'], ['zinnia-org/example-repo', 'myZinniaOrg/example_repoKey'],
    ['zinnia_form.long-name', 'zinnia_form.long-name'],
    ['_syn', '_syn-extra'], ['_syn', '_syn_extra'], ['_syn', 'prefix-_syn.extra'], ['_synterm', '_synTerm-more'],
    ['synthetic-term', 'mySynthetic_termKey'], ['synthetic_term', 'other-syntheticTermKey'],
    ['synthetic.ext', 'mySynthetic.extKey'], ['syntheticterm', 'synthetic-termKey'],
    [restrictedTerm, `${restrictedTerm}Key`], [restrictedTerm, 'syntheticInternalTerm'],
    [restrictedTerm, 'synthetic-internal-term'], [restrictedTerm, 'synthetic_internalTerm'],
    ['synthetic.internal.term.key', 'mySyntheticInternalTermKeyValue'],
  ]) {
    const hash = createHash('sha256').update(term).digest('hex').slice(0, 16);
    for (const options of [{ terms: new Set([term]) }, { fingerprints: new Set([hash]) }]) {
      assert.deepEqual(scanBuffer('notes', Buffer.from(text), options), ['notes: disclosure: restricted term'], text);
      assert.deepEqual(scanBuffer(`lib/${text}.js`, '', options), ['[redacted path]: disclosure: restricted term'], text);
    }
  }
  const options = { terms: new Set(['zinnia-form.example']) };
  assert.deepEqual(findSecretHits('azinnia-form.example zinnia-form.examples', options), []);
});

test('tree scan skips the worktree .git file but scans nested .git files', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'scan-worktree-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'nested'));
  writeFileSync(join(root, '.git'), `gitdir: /${restrictedTerm}`);
  writeFileSync(join(root, 'nested', '.git'), restrictedTerm);
  assert.deepEqual(scanTree(root, synthetic), ['nested/.git: disclosure: restricted term']);
});

test('tree scan skips only root build outputs and checks symlink names and targets without following links', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'lucy-scan-tree-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const dir of ['dist', 'coverage', 'docs/dist', 'docs/coverage', 'docs/node_modules', 'docs/.git']) {
    mkdirSync(join(root, dir), { recursive: true });
    writeFileSync(join(root, dir, 'notes.txt'), restrictedTerm);
  }
  symlinkSync('missing', join(root, `${restrictedTerm}.txt`));
  symlinkSync(`missing/${restrictedTerm}`, join(root, 'shortcut'));
  symlinkSync('dist/notes.txt', join(root, 'ignored'));
  assert.deepEqual(scanTree(root, synthetic).sort(), [
    '[redacted path]: disclosure: restricted term',
    'docs/coverage/notes.txt: disclosure: restricted term',
    'docs/dist/notes.txt: disclosure: restricted term',
    'shortcut: disclosure: restricted term',
  ]);
});

test('scanBuffer detects UTF-8 and UTF-16 restricted terms and deduplicates reports across encodings', () => {
  const expected = ['notes: disclosure: restricted term'];
  const term = 'zinnia-\u00e9toile';
  assert.deepEqual(scanBuffer('notes', Buffer.from(term), { terms: new Set([term]) }), expected);
  const le = Buffer.from(restrictedTerm, 'utf16le');
  assert.deepEqual(scanBuffer('notes', le, synthetic), expected);
  assert.deepEqual(scanBuffer('notes', Buffer.from(`\ufeff${restrictedTerm}`, 'utf16le').swap16(), synthetic), expected);
  assert.deepEqual(scanBuffer('notes', Buffer.concat([Buffer.from(`${restrictedTerm}\n`), le]), synthetic), expected);
});

test('pack scan skips lifecycle scripts and checks included paths and contents outside the tree scan', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'lucy-scan-pack-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'package.json'), JSON.stringify({
    name: 'scan-test', version: '1.0.0', files: ['dist'], scripts: { prepack: 'node -e "process.exit(1)"' },
  }));
  writeFileSync(join(root, 'excluded.txt'), restrictedTerm);
  const dist = join(root, 'dist');
  mkdirSync(dist);
  writeFileSync(join(dist, 'notes.txt'), 'public notes');
  assert.deepEqual(scanTree(root, synthetic), ['excluded.txt: disclosure: restricted term']);
  assert.deepEqual(scanPackFiles(root, synthetic), []);

  const notes = join(dist, 'notes.txt');
  writeFileSync(join(dist, 'tail.txt'), 'public notes');
  writeFileSync(notes, restrictedTerm.padStart(512));
  assert.deepEqual(scanPackFiles(root, synthetic), ['npm pack: disclosure: restricted term']);
  writeFileSync(notes, gzipSync(restrictedTerm));
  assert.deepEqual(scanPackFiles(root, synthetic), ['npm pack: disclosure: restricted term']);
  writeFileSync(notes, 'public notes');
  writeFileSync(join(dist, `${restrictedTerm}.txt`), 'public notes');
  assert.deepEqual(scanPackFiles(root, synthetic), ['npm pack: disclosure: restricted term']);
  writeFileSync(notes, 'SYN-123');
  writeFileSync(join(dist, 'key.txt'), sampleCloudAccessKey());
  const hits = scanPackFiles(root, synthetic);
  assert.equal(hits.length, 3);
  assert.ok(hits.includes('npm pack: disclosure: ticket ID'));
  assert.ok(hits.some((hit) => hit.startsWith('npm pack: /')));
  assert.ok(hits.every((hit) => !hit.includes(restrictedTerm)));
});

test('pack scan redacts npm errors and selects the root even when workspaces are enabled', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'lucy-scan-workspaces-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'package.json'), '{');
  assert.throws(() => scanPackFiles(root), /^Error: npm pack failed \(\d+\)\.$/);

  writeFileSync(join(root, '.npmrc'), 'workspaces=true\n');
  writeFileSync(join(root, 'package.json'), JSON.stringify({
    name: 'scan-root', version: '1.0.0', private: true, workspaces: ['one', 'two'], files: ['notes.txt'],
  }));
  for (const name of ['one', 'two']) {
    mkdirSync(join(root, name));
    writeFileSync(join(root, name, 'package.json'), JSON.stringify({ name, version: '1.0.0' }));
  }
  writeFileSync(join(root, 'notes.txt'), sampleCloudAccessKey());
  const workspaceNotes = join(root, 'one', 'notes.txt');
  writeFileSync(workspaceNotes, restrictedTerm);
  assert.deepEqual(scanPackFiles(root, synthetic), scanBuffer('npm pack', sampleCloudAccessKey(), synthetic));

  const { execFileSync } = childProcess;
  t.mock.method(childProcess, 'execFileSync', (...args) => {
    const output = execFileSync(...args);
    writeFileSync(workspaceNotes, 'public notes');
    return output;
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  assert.deepEqual(scanPackFiles(join(root, 'one'), synthetic), ['npm pack: disclosure: restricted term']);
});

test('pack scan redacts malformed metadata and missing files and rejects mismatched identities', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'lucy-scan-pack-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const pkg = { name: 'scan-test', version: '1.0.0' };
  const manifest = join(root, 'package.json');
  const packed = { ...pkg, filename: 'scan-test.tgz' };
  let output = JSON.stringify([packed]);
  const header = Buffer.alloc(512);
  header.write('example-repo/notes');
  header.write('00000000000', 124);
  header.write('ustar', 257);
  header.write('package/zinnia-org', 345);
  const manifestHeader = Buffer.alloc(512);
  manifestHeader.write('package/package.json');
  manifestHeader.write('00000000000', 124);
  let entries = [manifestHeader, header];
  let directory;
  t.mock.method(childProcess, 'execFileSync', (_, args) => {
    directory = args[args.indexOf('--pack-destination') + 1];
    writeFileSync(join(directory, packed.filename), gzipSync(Buffer.concat(entries)));
    return output;
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });

  const redacted = /^Error: npm pack scan failed\.$/;
  assert.throws(() => scanPackFiles(root), redacted);
  writeFileSync(manifest, restrictedTerm);
  assert.throws(() => scanPackFiles(root), redacted);
  writeFileSync(manifest, JSON.stringify(pkg));
  entries = [Buffer.alloc(1024)];
  assert.throws(() => scanPackFiles(root), redacted);
  entries = [header];
  assert.throws(() => scanPackFiles(root), redacted);
  entries = [manifestHeader, header];
  assert.deepEqual(scanPackFiles(root), []);
  assert.equal(existsSync(directory), false);
  assert.deepEqual(scanPackFiles(root, { terms: new Set(['zinnia-org/example-repo']) }), ['npm pack: disclosure: restricted term']);
  header.write(restrictedTerm.padStart(100, '/'), 157);
  for (const type of ['1', '2']) {
    header.write(type, 156);
    assert.deepEqual(scanPackFiles(root, synthetic), ['npm pack: disclosure: restricted term']);
  }
  header.write('00000000001', 124);
  assert.throws(() => scanPackFiles(root), redacted);
  header.write('00000000000', 124);
  output = JSON.stringify([packed, packed]);
  assert.throws(() => scanPackFiles(root), redacted);
  for (const change of [{ name: 'workspace' }, { version: '2.0.0' }, { filename: restrictedTerm }]) {
    output = JSON.stringify([{ ...packed, ...change }]);
    assert.throws(() => scanPackFiles(root), redacted);
    assert.equal(existsSync(directory), false);
  }
  output = restrictedTerm;
  assert.throws(() => scanPackFiles(root), redacted);
});

test('gzip scan checks the original filename even when decompression succeeds', () => {
  const gzip = gzipSync('ordinary text');
  gzip[3] |= 8;
  const named = Buffer.concat([gzip.subarray(0, 10), Buffer.from(`${restrictedTerm}.txt\0`), gzip.subarray(10)]);
  assert.deepEqual(scanBuffer('notes.gz', named, synthetic), ['notes.gz: disclosure: restricted term']);
});

test('gzipped archive scan decompresses and detects planted credentials', () => {
  const raw = Buffer.from(`note\n${sampleCloudAccessKey()}\n`, 'utf8');
  assert.ok(scanBuffer('raw', raw).length > 0);
  const gzipped = gzipSync(raw);
  assert.equal(findSecretHits(gzipped.toString('latin1')).length, 0);
  const hits = scanBuffer('planted.tgz', gzipped);
  assert.ok(hits.some((hit) => hit.includes('planted.tgz')));
});
