import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { loadStdioConfig } from '../../src/mcp/config.mjs';
import { runInstaller } from '../../src/mcp/install.mjs';

const key = 'test-token';
const ciphertext = '01000000abcdefff';
const read = (path) => readFileSync(path, 'utf8');

function fixture(t, platform = 'linux') {
  const home = mkdtempSync(join(tmpdir(), 'lucy-install-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const environment = { APPDATA: join(home, 'app data') };
  const calls = [];
  const requests = [];
  const options = {
    home, environment, platform,
    run(file, args, input) {
      calls.push({ file, args, input });
      if (input === undefined || input === ciphertext) return key;
      return platform === 'win32' ? ciphertext : '';
    },
    fetchImpl(url, request) {
      requests.push({ url, request });
      return Response.json({
        schema_version: '1', request_id: 'req_test', as_of: '2026-08-20T00:00:00.000Z',
        consistency: 'canonical_active', scope: { kind: 'user' }, results: [], notices: ['private notice'],
      });
    },
  };
  async function cli(args, stdin = Readable.from([`${key}\r\n`])) {
    let output = '';
    const code = await runInstaller(args, { ...options, stdin, stderr: { write: (s) => { output += s; } } });
    assert.doesNotMatch(output, /test-token|private notice/);
    return { code, output };
  }
  return { home, options, calls, requests, cli };
}

for (const [platform, client] of [['linux', 'cursor'], ['darwin', 'claude'], ['win32', 'codex']]) {
  test(`${platform}: install, load and uninstall ${client} without disclosing the key`, async (t) => {
    const { home, calls, requests, options, cli } = fixture(t, platform);
    const path = {
      claude: join(home, '.claude.json'), cursor: join(home, '.cursor', 'mcp.json'),
      codex: join(home, '.codex', 'config.toml'),
    }[client];
    const install = ['install', '--client', client];
    const uninstall = ['uninstall', '--client', client];
    assert.equal((await cli(uninstall)).code, 0);
    assert.equal(existsSync(path), false);
    assert.equal(calls.length, 0);
    assert.deepEqual(await cli(install), { code: 0, output: 'Recall: passed.\n' });
    const first = read(path);
    assert.ok(!first.includes(key));
    if (process.platform !== 'win32') assert.equal(statSync(path).mode & 0o777, 0o600);
    const env = client === 'codex'
      ? Object.fromEntries([...first.matchAll(/^(LUCY_\w+) = "([^"]+)"/gm)].map(([, k, v]) => [k, v]))
      : JSON.parse(first).mcpServers.lucy.env;
    assert.equal(env.LUCY_MEMORY_BASE_URL, 'https://www.trylucy.ai');
    assert.equal(env.LUCY_MEMORY_PERMISSIONS, 'memory:read,memory:propose');
    assert.equal(env.LUCY_MEMORY_TOKEN, undefined);
    assert.equal((await cli(install)).code, 0);
    assert.equal(read(path), first);
    assert.equal(requests.length, 2);
    for (const { url, request } of requests) {
      assert.match(url, /^https:\/\/www\.trylucy\.ai\/.*\/recall$/);
      assert.equal(request.headers.authorization, `Bearer ${key}`);
    }
    const config = await loadStdioConfig({ ...options.environment, ...env }, options);
    assert.equal(config.token, key);
    assert.equal(calls.length, 3);
    const file = join(options.environment.APPDATA, 'lucy-memory-mcp', 'codex.dpapi');
    if (platform === 'darwin') {
      assert.deepEqual(calls[0].args, ['-i']);
      assert.match(calls[0].input, new RegExp(`-X ${Buffer.from(key).toString('hex')}\n$`));
      assert.equal(calls[2].args[0], 'find-generic-password');
    } else {
      assert.equal(calls[0].input, key);
      if (platform === 'linux') {
        assert.equal(calls[0].file, 'secret-tool');
        assert.equal(calls[2].args[0], 'lookup');
      } else {
        assert.match(calls[0].file, /powershell\.exe$/);
        assert.equal(read(file), ciphertext);
        assert.equal(calls[2].input, ciphertext);
      }
    }
    assert.equal((await cli(uninstall)).code, 0);
    const after = read(path);
    if (client === 'codex') {
      assert.equal(after, '');
      assert.equal(existsSync(file), false);
    } else {
      assert.deepEqual(JSON.parse(after).mcpServers, {});
      assert.equal(calls.at(-1).args[0], platform === 'linux' ? 'clear' : 'delete-generic-password');
    }
    const count = calls.length;
    assert.equal((await cli(uninstall)).code, 0);
    assert.equal(read(path), after);
    assert.equal(calls.length, count);
    for (const { file, args } of calls) {
      assert.ok(!JSON.stringify([file, args]).includes(key));
      assert.ok(!JSON.stringify(args).includes(Buffer.from(key).toString('hex')));
    }
  });
}

test('JSON edits preserve unrelated bytes, nested keys, large numbers and mode', async (t) => {
  const { home, cli } = fixture(t);
  const path = join(home, '.claude.json');
  const before = ' {\r\n  "a":9007199254740993, "mcpServers": {"other":[{"lucy":"},\\""}], ';
  const after = ', "b":true}, "lucy":null }\r\n';
  writeFileSync(path, `${before}"lucy" : {"old":true}${after}`, { mode: 0o640 });
  const mode = statSync(path).mode;
  assert.equal((await cli(['install', '--client', 'claude', '--base-url', 'https://example.org'])).code, 0);
  const installed = read(path);
  assert.ok(installed.startsWith(`${before}"lucy" : {`) && installed.endsWith(after));
  assert.equal(JSON.parse(installed).mcpServers.lucy.env.LUCY_MEMORY_BASE_URL, 'https://example.org');
  assert.equal((await cli(['uninstall', '--client', 'claude'])).code, 0);
  assert.equal(read(path), before.trimEnd() + after.slice(1));
  assert.equal(statSync(path).mode, mode);
});

test('Codex honors CODEX_HOME and leaves unrelated tables and multiline values intact', async (t) => {
  const { home, options, cli } = fixture(t);
  options.environment.CODEX_HOME = join(home, 'custom');
  mkdirSync(options.environment.CODEX_HOME);
  const path = join(options.environment.CODEX_HOME, 'config.toml');
  const start = 'model = "a"\r\nnote = """\r\n[mcp_servers.lucy]\r\n"""\r\n';
  const other = '# keep\r\n[mcp_servers.lucy2]\r\ncommand = "keep"\r\n[[tools]]\r\nid = 3\r\n';
  const old = '[mcp_servers."lucy"] # old\r\nargs = [\r\n["old"]\r\n]\r\n';
  writeFileSync(path, start + old + other + '[mcp_servers.lucy.env]\r\nOLD = "remove"\r\n');
  const args = ['install', '--client', 'codex'];
  assert.equal((await cli(args)).code, 0);
  const first = read(path);
  assert.ok(first.startsWith(start + other + '[mcp_servers.lucy]\r\n'));
  assert.doesNotMatch(first, /"old"|"remove"/);
  assert.equal((await cli(args)).code, 0);
  assert.equal(read(path), first);
  assert.equal((await cli(['uninstall', '--client', 'codex'])).code, 0);
  assert.equal(read(path), start + other);
});

test('invalid config or arguments never write or touch the store', async (t) => {
  const { home, calls, requests, cli } = fixture(t);
  const path = join(home, '.claude.json');
  for (const text of ['', '{', '[]', '{"mcpServers":null}']) {
    writeFileSync(path, text);
    for (const action of ['install', 'uninstall']) {
      assert.equal((await cli([action, '--client', 'claude'])).code, 1);
      assert.equal(read(path), text);
    }
  }
  const args = ['install', '--client', 'cursor'];
  for (const invalid of [
    ['unknown'], ['install'], ['install', '--client', 'unknown'], [...args, '--token', key],
    [...args, key], [...args, '--client', 'codex'], ['uninstall', '--client', 'cursor', '--base-url', 'https://example.org'],
    ...['file:///a', 'http://example.org', 'http://localhost', `https://${key}@example.org`].map((url) => [...args, '--base-url', url]),
  ]) {
    const { code, output } = await cli(invalid);
    assert.equal(code, 1);
    assert.match(output, /^Usage:/);
  }
  assert.equal((await cli(args, Readable.from([]))).code, 1);
  assert.equal((await cli([...args, '--base-url', `https://example.org/${key}`])).code, 1);
  assert.equal(existsSync(join(home, '.cursor', 'mcp.json')), false);
  assert.equal(calls.length + requests.length, 0);
});

test('TTY echo is restored and store failures are redacted and fail closed', async (t) => {
  const { home, options, requests, cli } = fixture(t);
  options.run = () => { throw new Error(key); };
  const raw = [];
  const stdin = Object.assign(Readable.from([`${key}\r`]), {
    isTTY: true, isRaw: false, setRawMode: (value) => raw.push(value),
  });
  const result = await cli(['install', '--client', 'cursor'], stdin);
  assert.equal(result.code, 1);
  assert.match(result.output, /LUCY_MEMORY_TOKEN/);
  assert.deepEqual(raw, [true, false]);
  assert.equal(existsSync(join(home, '.cursor', 'mcp.json')), false);
  assert.equal(requests.length, 0);
});

test('stdio lookup requires explicit opt-in and never overrides an environment token', async (t) => {
  const { calls, options } = fixture(t);
  const env = { LUCY_MEMORY_PERMISSIONS: 'memory:read', LUCY_MEMORY_BASE_URL: 'https://example.org' };
  await assert.rejects(loadStdioConfig(env, options), { code: 'CONFIGURATION_ERROR' });
  const source = { ...env, LUCY_MEMORY_TOKEN_SOURCE: 'keychain', LUCY_MEMORY_CLIENT: 'cursor' };
  assert.equal((await loadStdioConfig({ ...source, LUCY_MEMORY_TOKEN: 'override' }, options)).token, 'override');
  assert.equal(calls.length, 0);
  options.run = () => { throw new Error(key); };
  await assert.rejects(loadStdioConfig(source, options), { code: 'SECURE_STORE_ERROR', message: /LUCY_MEMORY_TOKEN/ });
});

test('failed read-only check keeps the registration, hides details and suggests retry', async (t) => {
  const { home, options, cli } = fixture(t);
  options.environment.LUCY_MEMORY_ALLOW_INSECURE_LOOPBACK = 'true';
  let endpoint;
  options.fetchImpl = (url) => { endpoint = url; throw new Error(key); };
  const result = await cli(['install', '--client', 'claude', '--base-url', 'http://127.0.0.1:9000']);
  assert.equal(result.code, 1);
  assert.match(result.output, /Recall: failed.*retry/);
  assert.match(endpoint, /\/recall$/);
  const entry = JSON.parse(read(join(home, '.claude.json'))).mcpServers.lucy;
  assert.equal(entry.env.LUCY_MEMORY_ALLOW_INSECURE_LOOPBACK, 'true');
});
