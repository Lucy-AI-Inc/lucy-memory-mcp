import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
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
  const calls = [], requests = [];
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
    const path = join(home, { claude: '.claude.json', cursor: '.cursor/mcp.json', codex: '.codex/config.toml' }[client]);
    const install = ['install', '--client', client];
    const uninstall = ['uninstall', '--client', client];
    assert.equal((await cli(uninstall)).code, 0);
    assert.equal(existsSync(path), false);
    if (platform !== 'win32') assert.equal(calls.at(-1).args[0], platform === 'linux' ? 'clear' : 'delete-generic-password');
    assert.deepEqual(await cli(install), { code: 0, output: 'Recall: passed.\n' });
    const first = read(path);
    assert.ok(!first.includes(key));
    if (client === 'codex') assert.doesNotMatch(first, /env_vars/);
    if (process.platform !== 'win32') assert.equal(statSync(path).mode & 0o777, 0o600);
    const env = client === 'codex'
      ? Object.fromEntries([...first.matchAll(/^(LUCY_\w+) = "([^"]+)"/gm)].map(([, k, v]) => [k, v]))
      : JSON.parse(first).mcpServers.lucy.env;
    assert.equal(env.LUCY_MEMORY_BASE_URL, 'https://www.trylucy.ai');
    assert.equal(env.LUCY_MEMORY_PERMISSIONS, 'memory:read,memory:propose');
    assert.equal(env.LUCY_MEMORY_TOKEN, undefined);
    const account = env.LUCY_MEMORY_TOKEN_ACCOUNT;
    assert.match(account, new RegExp(`^${client}-[a-f0-9]{24}$`));
    assert.equal((await cli(install)).code, 0);
    assert.equal(read(path), first);
    assert.equal(requests.length, 2);
    for (const { url, request } of requests) {
      assert.match(url, /^https:\/\/www\.trylucy\.ai\/.*\/recall$/);
      assert.equal(request.headers.authorization, `Bearer ${key}`);
    }
    const config = await loadStdioConfig({ ...options.environment, ...env }, options);
    assert.equal(config.token, key);
    const [store, lookup] = calls.slice(-2);
    const file = join(options.environment.APPDATA, 'lucy-memory-mcp', `${account}.dpapi`);
    if (platform === 'darwin') {
      assert.deepEqual(store.args, ['-i']);
      assert.match(store.input, new RegExp(`-a ${account} -X ${Buffer.from(key).toString('hex')}\n$`));
      assert.equal(lookup.args[0], 'find-generic-password');
    } else {
      assert.equal(store.input, key);
      if (platform === 'linux') {
        assert.equal(store.file, 'secret-tool');
        assert.equal(lookup.args[0], 'lookup');
      } else {
        assert.match(store.file, /powershell\.exe$/);
        assert.equal(read(file), ciphertext);
        assert.equal(lookup.input, ciphertext);
      }
    }
    if (platform !== 'win32') assert.equal(lookup.args.at(-1), account);
    assert.equal((await cli(uninstall)).code, 0);
    const after = read(path);
    if (client === 'codex') {
      assert.equal(after, '');
      assert.equal(existsSync(file), false);
    } else {
      assert.deepEqual(JSON.parse(after).mcpServers, {});
      assert.equal(calls.at(-1).args[0], platform === 'linux' ? 'clear' : 'delete-generic-password');
    }
    if (platform === 'win32') writeFileSync(file, ciphertext);
    const count = calls.length;
    assert.equal((await cli(uninstall)).code, 0);
    assert.equal(read(path), after);
    if (platform === 'win32') assert.equal(existsSync(file), false);
    else assert.equal(calls[count].args.at(-1), account);
    for (const { file, args } of calls) {
      assert.ok(!JSON.stringify([file, args]).includes(key));
      assert.ok(!JSON.stringify(args).includes(Buffer.from(key).toString('hex')));
    }
  });
}

test('Linux verifies a silent clear failure before reporting success', { skip: process.platform !== 'linux' }, async (t) => {
  const { home, options, cli } = fixture(t);
  delete options.run;
  const path = process.env.PATH;
  t.after(() => { process.env.PATH = path; });
  process.env.PATH = home;
  for (const [lookup, expected] of [['exit 1', 0], [`echo ${key}`, 1], ['exit 2', 1]]) {
    writeFileSync(join(home, 'secret-tool'), `#!/bin/sh\n[ "$1" = lookup ] || exit 1\n${lookup}\n`, { mode: 0o700 });
    const { code, output } = await cli(['uninstall', '--client', 'cursor']);
    assert.equal(code, expected);
    if (expected) assert.match(output, /Cannot access the secure store/);
  }
});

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
  const start = 'model = "\\U0010FFFF"\r\nnote = """\\uD7FF\\\r\n  \\\\q\r\n[mcp_servers.lucy]\r\n"""\r\n'
    + `[mcp_servers]\r\nother = { args = ["keep"] }\r\n`;
  const other = '# keep\r\n[mcp_servers.lucy2]\r\ncommand = "keep"\r\n[[tools]]\r\nid = 3\r\n[[tools]]\r\nid = 4\r\n';
  const old = '[mcp_servers."lucy"] # old\r\nargs = [\r\n["old"]\r\n]\r\n'
    + '[mcp_servers.lucy.http_headers]\r\nfoo = "remove"\r\n'
    + `[[ 'mcp_servers' . lucy . tools ]]\r\nname = 'remove'\r\n`;
  writeFileSync(path, start + old + other + '[mcp_servers.lucy.env]\r\nOLD = "remove"\r\n');
  const args = ['install', '--client', 'codex'];
  assert.equal((await cli(args)).code, 0);
  const first = read(path);
  assert.ok(first.startsWith(start + other + '[mcp_servers.lucy]\r\n'));
  assert.doesNotMatch(first, /"old"|"remove"/);
  assert.equal((await cli(args)).code, 0);
  assert.equal(read(path), first);
  writeFileSync(path, start + other + '[[mcp_servers.lucy]]\r\n[[mcp_servers.lucy.tools]]\r\nname = "remove"\r\n');
  assert.equal((await cli(['uninstall', '--client', 'codex'])).code, 0);
  assert.equal(read(path), start + other);
});

test('Linux Codex passes only session variable names to the server', async (t) => {
  const { home, options, cli } = fixture(t);
  options.environment.DBUS_SESSION_BUS_ADDRESS = 'private-address';
  options.environment.XDG_RUNTIME_DIR = 'private-dir';
  assert.equal((await cli(['install', '--client', 'codex'])).code, 0);
  const text = read(join(home, '.codex', 'config.toml'));
  assert.match(text, /^env_vars = \["DBUS_SESSION_BUS_ADDRESS", "XDG_RUNTIME_DIR"\]\n\[mcp_servers\.lucy\.env\]/m);
  assert.doesNotMatch(text, /private-address|private-dir/);
});

test('Codex refuses unmanaged server keys and malformed TOML before touching config or store', async (t) => {
  const { home, options, calls, cli } = fixture(t);
  options.environment.CODEX_HOME = home;
  const path = join(home, 'config.toml');
  for (const text of [
    'mcp_servers = { other = { command = "keep" } }', '[mcp_servers]\nlucy = { command = "node" }',
    'mcp_servers.lucy.x = 1', '["mcp_servers"]\n"lu\\u0063y".x = 1', '[[mcp_servers]]',
    'model =', 'model = # missing', 'bad line', '[broken', 'x = [1,\n', 'x = "unterminated',
    '[mcp_servers.lucy]\ncommand =', 'x = """unterminated', 'x = 1 garbage', 'x = "bad\\q"',
    'x = """bad\\q"""', 'x = "\\uD800"', 'x = """\\U0000DFFF"""', 'x = "\\U00110000"', '"\\uD800" = 1',
    'model = "a"\nmodel = "b"', '[a]\nx = 1\n"x" = 2', '[a]\n[b]\n[a]', '[a.b]\n["a".b]',
    '[[a]]\nx = 1\nx = 2', 'a = { x = 1, x = 2 }', 'a.b = 1\na."b" = 2',
  ]) {
    writeFileSync(path, text);
    for (const action of ['install', 'uninstall']) {
      const { code, output } = await cli([action, '--client', 'codex']);
      assert.equal(code, 1, text);
      assert.match(output, /TOML/);
      assert.equal(read(path), text);
    }
  }
  assert.equal(calls.length, 0);
});

test('a held profile lock blocks install and uninstall without changes', async (t) => {
  const { home, calls, cli } = fixture(t);
  const path = join(home, '.claude.json');
  const lock = `${path}.lucy.lock`;
  writeFileSync(path, '{}');
  writeFileSync(lock, 'held');
  for (const action of ['install', 'uninstall']) {
    const { code, output } = await cli([action, '--client', 'claude']);
    assert.equal(code, 1);
    assert.match(output, /another install is running/i);
    assert.ok(output.includes(lock));
    assert.equal(read(path), '{}');
    assert.equal(read(lock), 'held');
  }
  assert.equal(calls.length, 0);
});

test('a symlinked profile uses the same account as its real path', { skip: process.platform !== 'linux' }, async (t) => {
  const { home, options, calls, cli } = fixture(t);
  mkdirSync(join(home, 'real'));
  symlinkSync(join(home, 'real'), join(home, 'alias'));
  options.environment.CODEX_HOME = join(home, 'alias', 'profile');
  assert.equal((await cli(['install', '--client', 'codex'])).code, 0);
  const account = calls.at(-1).args.at(-1);
  options.environment.CODEX_HOME = join(home, 'real', 'profile');
  assert.equal((await cli(['uninstall', '--client', 'codex'])).code, 0);
  assert.equal(calls.at(-1).args.at(-1), account);
});

test('a failed config write restores or clears the new key and never clears on uninstall', async (t) => {
  const { home, options, calls, cli } = fixture(t);
  const path = join(home, '.claude.json');
  const original = '{"mcpServers":{"lucy":{"old":true}}}';
  writeFileSync(path, original);
  options.writeConfig = () => { throw new Error(key); };
  for (const previous of ['old-key', undefined]) {
    calls.length = 0;
    options.run = (_, [action], input) => { calls.push([action, input]); return action === 'lookup' ? previous : ''; };
    assert.equal((await cli(['install', '--client', 'claude'])).code, 1);
    assert.deepEqual(calls, [['lookup', undefined], ['store', key], [previous ? 'store' : 'clear', previous]]);
  }
  calls.length = 0;
  assert.equal((await cli(['uninstall', '--client', 'claude'])).code, 1);
  assert.equal(calls.length, 0);
  assert.equal(read(path), original);
});

for (const [client, variable, file] of [['claude', 'CLAUDE_CONFIG_DIR', '.claude.json'], ['codex', 'CODEX_HOME', 'config.toml']]) {
  test(`${client} isolates keys by profile and retries cleanup after a failed clear`, async (t) => {
    const { home, options, calls, cli } = fixture(t);
    const install = ['install', '--client', client];
    const uninstall = ['uninstall', '--client', client];
    assert.equal((await cli(install)).code, 0);
    const first = calls.at(-1).args.at(-1);
    options.environment[variable] = join(home, 'second');
    assert.equal((await cli(install)).code, 0);
    const second = calls.at(-1).args.at(-1);
    assert.notEqual(first, second);
    const path = join(home, 'second', file);
    assert.ok(read(path).includes(second));
    const run = options.run;
    options.run = () => { throw new Error(key); };
    assert.equal((await cli(uninstall)).code, 1);
    assert.ok(!read(path).includes(second));
    options.run = run;
    assert.equal((await cli(uninstall)).code, 0);
    assert.deepEqual([calls.at(-1).args[0], calls.at(-1).args.at(-1)], ['clear', second]);
  });
}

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
  options.run = (_, args) => { if (args[0] === 'store') throw new Error(key); };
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
  const account = `cursor-${'a'.repeat(24)}`;
  const source = { ...env, LUCY_MEMORY_TOKEN_SOURCE: 'keychain', LUCY_MEMORY_TOKEN_ACCOUNT: account };
  assert.equal((await loadStdioConfig({ ...source, LUCY_MEMORY_TOKEN: 'override' }, options)).token, 'override');
  for (const id of [undefined, 'cursor', `../${account}`, `${account}\n`, `${account}0`, account.toUpperCase()]) {
    await assert.rejects(loadStdioConfig({ ...source, LUCY_MEMORY_TOKEN_ACCOUNT: id }, options), { code: 'SECURE_STORE_ERROR' });
  }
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
