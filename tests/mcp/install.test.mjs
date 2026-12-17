import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import test from 'node:test';
import { loadStdioConfig } from '../../src/mcp/config.mjs';
import { runInstaller } from '../../src/mcp/install.mjs';
import { invalidRoot, secureStore } from '../../src/mcp/secure-store.mjs';

const key = 'test-token', ciphertext = '01000000abcdefff', account = `claude-${'a'.repeat(24)}`, read = (path) => readFileSync(path, 'utf8');
const markers = { LUCY_MEMORY_TOKEN_SOURCE: 'keychain', LUCY_MEMORY_TOKEN_ACCOUNT: account }, managed = JSON.stringify({ env: markers });
const passthrough = `"LUCY_MEMORY_TOKEN",{ name = 'LUCY_MEMORY_TRANSPORT_MODULE', source = "local" }`;

function fixture(t, platform = 'linux') {
  const home = mkdtempSync(join(tmpdir(), 'lucy-install-')).replace(/^\//, '//'); // Simulate UNC on POSIX.
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const calls = [], requests = [], options = { home, platform, signals: new EventEmitter(), environment: { APPDATA: `${home}/app data` },
    run(file, args, input) {
      calls.push({ file, args, input });
      if (['lookup', 'find-generic-password'].includes(args[0]) || input === ciphertext) return key;
      return platform === 'win32' ? ciphertext : '';
    },
    fetchImpl(url, request) {
      requests.push({ url, request });
      return Response.json({ schema_version: '1', request_id: 'req_test', as_of: '2026-08-20T00:00:00.000Z',
        consistency: 'canonical_active', scope: { kind: 'user' }, results: [], notices: ['private notice'] });
    },
  };
  async function cli(args, expected = 0, stdin = Readable.from([`${key}\r\n`])) {
    let output = '';
    const code = await runInstaller(args, { ...options, stdin, stderr: { write: (s) => { output += s; } } });
    assert.doesNotMatch(output, /test-token|private notice/);
    assert.equal(code, expected, output);
    return output;
  }
  return { home, options, calls, requests, cli, json: join(home, '.claude.json') };
}

for (const [platform, client] of [['linux', 'cursor'], ['darwin', 'claude'], ['win32', 'codex']]) {
  test(`${platform}: install, load and uninstall ${client} without disclosing the key`, async (t) => {
    const { home, calls, requests, options, cli } = fixture(t, platform), clear = platform === 'linux' ? 'clear' : 'delete-generic-password';
    const path = join(home, { claude: '.claude.json', cursor: '.cursor/mcp.json', codex: '.codex/config.toml' }[client]);
    const install = ['install', '--client', client], uninstall = ['uninstall', '--client', client], windows = platform === 'win32';
    if (client === 'cursor') Object.assign(options.environment, { CODEX_HOME: 'relative', CLAUDE_CONFIG_DIR: 'relative' });
    assert.deepEqual([await cli(uninstall), existsSync(path)], ['', false]);
    if (!windows) assert.equal(calls[0].args[0], clear);
    assert.equal(await cli(install), 'Recall: passed.\n');
    const first = read(path);
    assert.ok(!first.includes(key) && (client !== 'codex' || !first.includes('env_vars')));
    if (process.platform !== 'win32') assert.equal(statSync(path).mode & 0o777, 0o600);
    const env = client === 'codex' ? Object.fromEntries([...first.matchAll(/^(LUCY_\w+) = "([^"]+)"/gm)].map(([, k, v]) => [k, v]))
      : JSON.parse(first).mcpServers.lucy.env;
    const { LUCY_MEMORY_BASE_URL: url, LUCY_MEMORY_PERMISSIONS: permissions, LUCY_MEMORY_TOKEN_ACCOUNT: account } = env;
    assert.deepEqual([url, permissions, env.LUCY_MEMORY_TOKEN], ['https://www.trylucy.ai', 'memory:read,memory:propose', undefined]);
    assert.match(account, new RegExp(`^${client}-[a-f0-9]{24}$`));
    assert.deepEqual([await cli(install), read(path), requests.length], ['Recall: passed.\n', first, 2]);
    for (const { url, request } of requests) {
      assert.match(url, /^https:\/\/www\.trylucy\.ai\/.*\/recall$/);
      assert.equal(request.headers.authorization, `Bearer ${key}`);
    }
    assert.equal((await loadStdioConfig({ ...options.environment, ...env }, options)).token, key);
    const [store, lookup] = calls.slice(-2), file = join(options.environment.APPDATA, 'lucy-memory-mcp', `${account}.dpapi`);
    if (platform === 'darwin') {
      assert.deepEqual([store.args, lookup.args[0]], [['-i'], 'find-generic-password']);
      assert.match(store.input, new RegExp(`-a ${account} -X ${Buffer.from(key).toString('hex')}\n$`));
    } else if (windows) {
      assert.match(store.file, /powershell\.exe$/);
      assert.deepEqual([store.input, read(file), lookup.input], [key, ciphertext, ciphertext]);
      const withVars = first.replace('command =', 'env_vars = ["LANG"]\ncommand =');
      writeFileSync(path, withVars.replace('["LANG"', `[${passthrough},"LANG"`));
      assert.deepEqual([await cli(install), read(path)], ['Recall: passed.\n', withVars]);
    } else assert.deepEqual([store.file, store.input, lookup.args[0]], ['secret-tool', key, 'lookup']);
    if (!windows) assert.equal(lookup.args.at(-1), account);
    await cli(uninstall);
    const after = read(path), count = calls.length, cleared = calls.at(platform === 'linux' ? -2 : -1).args[0];
    if (windows) assert.deepEqual([after, existsSync(file)], ['', false]);
    else assert.deepEqual([JSON.parse(after).mcpServers, cleared], [{}, clear]);
    if (windows) writeFileSync(file, ciphertext);
    assert.deepEqual([await cli(uninstall), read(path), windows ? existsSync(file) : calls[count].args.at(-1)], ['', after, windows ? false : account]);
    const argv = JSON.stringify(calls.map(({ file, args }) => [file, args]));
    assert.ok(!argv.includes(key) && !argv.includes(Buffer.from(key).toString('hex')));
  });
}
for (const action of ['lookup', 'clear']) test(`macOS ${action}: exit 44 requires a missing item diagnostic`, async (t) => {
  let stderr = 'security: The specified item could not be found in the keychain.\n';
  t.mock.method(childProcess, 'execFile', (_, args, options, done) =>
    ({ stdin: new PassThrough().on('finish', () => done({ code: 44 }, '', stderr)) }));
  assert.equal(await secureStore(action, account, { platform: 'darwin' }), undefined);
  stderr = 'security: search failed';
  await assert.rejects(secureStore(action, account, { platform: 'darwin' }), { code: 'SECURE_STORE_ERROR' });
});
test('Linux limits helper environment and runtime and checks for locked items after removal', { skip: process.platform !== 'linux' }, async (t) => {
  const { home, options, cli } = fixture(t), env = process.env, exec = t.mock.method(childProcess, 'execFile');
  delete options.run;
  t.after(() => { process.env = env; });
  process.env = { PATH: home, LUCY_MEMORY_TOKEN: key, Lucy_Memory_Token: key, OTHER_SECRET: key };
  const clean = '[ -z "$LUCY_MEMORY_TOKEN$Lucy_Memory_Token$OTHER_SECRET" ]';
  for (const [search, expected] of [[clean, 0], [`echo ${key}`, 1], ['echo locked >&2', 1], ['exit 1', 1], ['exit 2', 1]]) {
    writeFileSync(join(home, 'secret-tool'), `#!/bin/sh\n[ "$1 $2" = "search --all" ] || exit 1\n${search}\n`, { mode: 0o700 });
    assert.match(await cli(['uninstall', '--client', 'cursor'], expected), expected ? /Cannot access the secure store/ : /^$/);
  }
  const { timeout, killSignal } = exec.mock.calls[0].arguments[2];
  assert.deepEqual([timeout, killSignal], [60_000, 'SIGKILL']);
});

for (const custom of [false, true]) test(`Claude prefers legacy JSON and preserves bytes and mode (custom: ${custom})`, async (t) => {
  const { home, options, cli } = fixture(t), dir = join(home, custom ? 'custom' : '.claude');
  if (custom) options.environment.CLAUDE_CONFIG_DIR = dir;
  mkdirSync(dir);
  const path = join(dir, '.config.json'), fallback = join(custom ? dir : home, '.claude.json');
  writeFileSync(fallback, '{}');
  writeFileSync(path, '{}', { mode: 0o640 });
  const mode = statSync(path).mode;
  await cli(['install', '--client', 'claude']);
  const entry = JSON.parse(read(path)).mcpServers.lucy, env = { ...entry.env, EXTRA: 'keep' };
  const before = (custom ? '\uFEFF' : '') + ' {\r\n  "a":9007199254740993, "mcpServers": {"other":[{"lucy":"},\\""}], ';
  const after = ', "b":true}, "lucy":null }\r\n', edited = { ...entry, command: 'old', args: [], enabled: false,
    env: { ...env, LUCY_MEMORY_TOKEN: 'old', LUCY_MEMORY_TRANSPORT_MODULE: 'old' } };
  writeFileSync(path, `${before}"lucy" : ${JSON.stringify(edited)}${after}`);
  await cli(['install', '--client', 'claude', '--base-url', 'https://example.org']);
  const installed = read(path);
  assert.ok(installed.startsWith(`${before}"lucy" : {`) && installed.endsWith(after));
  assert.deepEqual(JSON.parse(installed.replace(/^\uFEFF/, '')).mcpServers.lucy,
    { ...entry, enabled: false, env: { ...env, LUCY_MEMORY_BASE_URL: 'https://example.org' } });
  assert.deepEqual([await cli(['uninstall', '--client', 'claude']), read(path), statSync(path).mode, read(fallback)], ['', before.trimEnd() + after.slice(1), mode, '{}']);
});
test('Codex honors CODEX_HOME, preserves unrelated TOML and passes only session variable names', async (t) => {
  const { home, options, calls, cli } = fixture(t), args = ['install', '--client', 'codex', '--base-url', 'https://example.org/a\x7fb'];
  Object.assign(options.environment, { CODEX_HOME: join(home, 'custom'), DBUS_SESSION_BUS_ADDRESS: 'private-address', XDG_RUNTIME_DIR: 'private-dir' });
  await cli(args);
  const account = calls.at(-1).args.at(-1), path = join(options.environment.CODEX_HOME, 'config.toml');
  assert.match(read(path), /^env_vars = \["DBUS_SESSION_BUS_ADDRESS","XDG_RUNTIME_DIR"\]$/m);
  const start = '\uFEFFmodel = "\\U0010FFFF"\r\nnote = """\\uD7FF\\\r\n  \\\\q\r\n[mcp_servers.lucy]\r\n"""\r\n'
    + 'dates = [1979-05-27T07:32:00Z, 1979-05-27 07:32:00.123-07:00, 2024-02-29t07:32:00, 2024-02-29, 07:32:00.1, 23:59:60]\r\n'
    + 'numbers = [0x7fff_ffff_ffff_ffff, 0o7_55, 0b10_01, -9_223_372_036_854_775_808, 1_2.3_4e+1_0]\r\n'
    + 'mcp_servers.other.command = "node"\r\nmcp_servers.other.args = ["keep"]\r\n';
  const other = '# keep\r\n[mcp_servers.lucy2]\r\ncommand = "keep"\r\n[[tools]]\r\nid = 3\r\n[[tools]]\r\nid = 4\r\n';
  const extras = `enabled = false\r\ntool_timeout_sec = 42\r\nenabled_tools = ["keep"]\r\n[[ 'mcp_servers' . lucy . tools ]]\r\nname = 'keep'\r\n`;
  const keep = `"LANG", # keep\r\n{ name = 'LC_ALL', source = "local" },{name="DBUS_SESSION_BUS_ADDRESS"}`;
  const env = `[mcp_servers.lucy.env]\r\nLUCY_MEMORY_TOKEN_SOURCE = 'keychain'\r\nLUCY_MEMORY_TOKEN_ACCOUNT = "${account}"\r\n`;
  writeFileSync(path, start + `[mcp_servers."lucy"] # old\r\nenv_vars = [${keep},${passthrough}]\r\nargs = [\r\n["old"]\r\n]\r\n` + extras + other + env
    + 'LUCY_MEMORY_TOKEN = "old"\r\nLUCY_MEMORY_TRANSPORT_MODULE = "old"\r\nLUCY_MEMORY_BASE_URL = "old"\r\nEXTRA = "keep"\r\n');
  await cli(args);
  const first = read(path);
  assert.ok(first.startsWith(start) && first.includes(extras + other) && first.includes('EXTRA = "keep"') && first.includes('https://example.org/a\\u007Fb'));
  assert.doesNotMatch(first, /"old"|private-address|private-dir|LUCY_MEMORY_(TOKEN|TRANSPORT_MODULE)\s*=/);
  assert.ok(first.includes(`env_vars = [${keep},"XDG_RUNTIME_DIR"]\r\n`));
  assert.deepEqual([await cli(args), read(path)], ['Recall: passed.\n', first]);
  assert.deepEqual([await cli(['uninstall', '--client', 'codex']), read(path)], ['', start + other]);
  const siblings = [start, '[mcp_servers]\r\nother = { args = ["keep"] }\r\n'];
  for (const sibling of siblings) for (const invalid of ['[[mcp_servers.lucy]]', '[mcp_servers.lucy]\r\nenv_vars = "LANG"', '[mcp_servers.lucy]\r\nenv_vars = [{ name = 42 }]']) {
    const text = sibling + other + invalid + '\r\n[[mcp_servers.lucy.tools]]\r\nname = "remove"\r\n' + env, count = calls.length;
    writeFileSync(path, text);
    assert.match(await cli(args, 1), /TOML/);
    assert.deepEqual([read(path), calls.length], [text, count]);
    assert.deepEqual([await cli(['uninstall', '--client', 'codex']), read(path)], ['', sibling + other]);
  }
});
test('install and uninstall refuse invalid, unmanaged, read-only or locked configs before store access', async (t) => {
  const { home, options, calls, cli, json } = fixture(t), toml = join(home, 'config.toml'), lock = `${json}.lucy.lock`;
  options.environment.CODEX_HOME = home;
  async function refuse(path, text, message, mode = 0o600) {
    writeFileSync(path, text, { mode });
    for (const action of ['install', 'uninstall']) {
      const output = await cli([action, '--client', path === toml ? 'codex' : 'claude'], 1);
      assert.match(output, message, text);
      if (existsSync(lock)) assert.ok(output.includes(lock));
      assert.deepEqual([read(path), calls.length], [text, 0]);
    }
  }
  const copied = `{"mcpServers":{"lucy":${managed}}}`, mismatch = /remove.*manually.*delete.*credential/i;
  if (process.platform !== 'win32') await refuse(json, copied, /read-only/i, 0o444);
  rmSync(json, { force: true });
  await refuse(json, copied, mismatch);
  await refuse(toml, `[mcp_servers.lucy.env]\nLUCY_MEMORY_TOKEN_SOURCE="keychain"\nLUCY_MEMORY_TOKEN_ACCOUNT="codex-${'a'.repeat(24)}"`, mismatch);
  for (const text of ['', '{', '[]', '{"mcpServers":null}']) await refuse(json, text, /config/);
  const unmanaged = ['null', '{"command":"node"}', managed.replace(account, 'bad'), managed.replace('keychain', 'other')];
  for (const value of unmanaged) await refuse(json, `{"mcpServers":{"lucy":${value}}}`, /lucy.*not managed/i);
  for (const text of [
    '[mcp_servers.lucy]\ncommand = "node"', '[mcp_servers.lucy.env]\nLUCY_MEMORY_TOKEN_SOURCE = "keychain"\nLUCY_MEMORY_TOKEN_ACCOUNT = "bad"',
    `[mcp_servers.lucy.env]\nLUCY_MEMORY_TOKEN_SOURCE = """\\nkeychain"""\nLUCY_MEMORY_TOKEN_ACCOUNT = "${account}"`,
    '[mcp_servers]\nlucy = { command = "node" }', 'mcp_servers.lucy.x = 1', '["mcp_servers"]\n"lu\\u0063y".x = 1',
  ]) await refuse(toml, text, /lucy.*not managed/i);
  for (const text of [
    'mcp_servers = { other = { command = "keep" } }', '[[mcp_servers]]', 'mcp_servers.other.x = 1\n[mcp_servers.other]',
    'x = 9223372036854775808', 'x = -9223372036854775809', 'x = 0x8000_0000_0000_0000', 'x = 0o1000000000000000000000', `x = 0b1${'0'.repeat(63)}`,
    'x = 2023-02-29', 'x = 25:01:00', 'x = 0b102', 'x = 1.2__3', 'x = 2025-01-01T24:59:00+01:00', 'x = 2025-01-01T23:60:00+00:01', 'x = 23:59:61',
    'model =', 'model = # missing', 'bad line', '[broken', 'x = [1,\n', 'x = "unterminated', 'x = 1e999', 'x = -1.0e9_99', 'x = """unterminated',
    '[mcp_servers.lucy]\ncommand =', 'x = 1 garbage', 'x = "bad\\q"', 'x = """bad\\q"""', 'x = "\\uD800"', 'x = """\\U0000DFFF"""', 'x = "\\U00110000"', '"\\uD800" = 1',
    'model = "a"\nmodel = "b"', '[a]\nx = 1\n"x" = 2', '[a]\n[b]\n[a]', '[a.b]\n["a".b]', '[[a]]\nx = 1\nx = 2', 'a = { x = 1, x = 2 }', 'a.b = 1\na."b" = 2',
  ]) await refuse(toml, text, /TOML/);
  writeFileSync(lock, 'held');
  await refuse(json, '{}', /another install is running/i);
  assert.equal(read(lock), 'held');
});
for (const signal of ['SIGINT', 'SIGTERM']) test(`${signal} during store defers exit until unlock and skips recall`, async (t) => {
  const { json, options, requests, cli } = fixture(t), lock = `${json}.lucy.lock`;
  options.run = async (_, [action]) => { if (action === 'store') options.signals.emit(signal); return key; };
  await cli(['install', '--client', 'claude'], 1);
  assert.deepEqual([existsSync(json), existsSync(lock), requests, options.signals.eventNames()], [true, false, [], []]);
});
test('a missing symlinked profile uses the same account as its real path', { skip: process.platform !== 'linux' }, async (t) => {
  const { home, options, calls, cli } = fixture(t), real = join(home, 'nested', 'real'), alias = join(home, 'alias');
  mkdirSync(real, { recursive: true });
  symlinkSync(real, alias);
  const via = `${alias}/../real/profile`, profile = join(real, 'profile');
  for (const [action, dir] of [['uninstall', via], ['install', via], ['install', join(alias, 'profile')], ['install', via], ['uninstall', profile]]) {
    options.environment.CODEX_HOME = dir;
    await cli([action, '--client', 'codex']);
    if (action === 'uninstall' && dir === via) rmSync(profile, { recursive: true });
    assert.equal(calls.at(-1).args.at(-1), calls[0].args.at(-1));
  }
});
test('a locked key blocks replacement; failed installs roll back under lock even after interruption', async (t) => {
  const { json: path, options, calls, cli } = fixture(t), lock = `${path}.lucy.lock`;
  await cli(['install', '--client', 'claude', '--base-url', 'https://example.org']);
  const original = read(path);
  options.writeConfig = () => { calls.push('write'); throw new Error(key); };
  for (const [previous, search, expected, rejectStore] of [
    [undefined, 'locked', ['lookup', 'search']],
    ['old-key', '', ['lookup', ['store', key], ['store', 'old-key']], true],
    [undefined, '', ['lookup', 'search', ['store', key], 'clear', 'search'], true],
    ['old-key', '', ['lookup', ['store', key], 'write', ['store', 'old-key']]],
    [undefined, '', ['lookup', 'search', ['store', key], 'write', 'clear', 'search']],
  ]) {
    let stored = previous;
    calls.length = 0;
    options.run = async (_, [action], input) => {
      await new Promise(setImmediate);
      if (previous && input === key) options.signals.emit('SIGINT');
      assert.ok(existsSync(lock));
      calls.push(input === undefined ? action : [action, input]);
      if (action === 'store' || action === 'clear') stored = input;
      if (rejectStore && input === key) throw new Error(key);
      return action === 'lookup' ? stored : action === 'search' ? search : '';
    };
    assert.match(await cli(['install', '--client', 'claude'], 1), search || rejectStore ? /Cannot access the secure store/ : /update client config/);
    assert.deepEqual([calls, stored, read(path), existsSync(lock)], [expected, previous, original, false]);
  }
  calls.length = 0;
  await cli(['uninstall', '--client', 'claude'], 1);
  assert.deepEqual([calls, read(path)], [['write'], original]);
});
for (const [client, variable, file] of [['claude', 'CLAUDE_CONFIG_DIR', '.claude.json'], ['codex', 'CODEX_HOME', 'config.toml']]) {
  test(`${client} isolates keys by profile and retries cleanup after a failed clear`, async (t) => {
    const { home, options, calls, cli } = fixture(t), install = ['install', '--client', client], uninstall = ['uninstall', '--client', client];
    options.environment = { APPDATA: 'relative', SystemRoot: 'relative' };
    await cli(install);
    const first = calls.at(-1).args.at(-1), dir = join(home, 'second');
    options.environment[variable] = dir;
    await cli(install);
    const second = calls.at(-1).args.at(-1), path = join(dir, file), attrs = ['service', 'lucy-memory-mcp', 'account', second];
    assert.ok(first !== second && read(path).includes(second));
    t.mock.method(options, 'run', () => { throw new Error(key); }, { times: 1 });
    assert.match(await cli(uninstall, 1), /rerun uninstall/i);
    assert.ok(!read(path).includes(second));
    await cli(uninstall);
    assert.deepEqual(calls.slice(-2).map((c) => c.args), [['clear', ...attrs], ['search', '--all', ...attrs]]);
  });
}
test('invalid roots, arguments, piped keys and TTY store failures leave no registration', async (t) => {
  const { home, options, calls, requests, cli } = fixture(t), args = ['install', '--client', 'cursor'];
  for (const [name, client] of [['Home', 'cursor'], ['CLAUDE_CONFIG_DIR', 'claude'], ['CODEX_HOME', 'codex'], ['APPDATA'], ['SystemRoot']]) {
    for (const root of ['\\profiles\\work', '/profiles/work', 'C:work', '\\\\server'])
      assert.equal(invalidRoot({ [name]: root }, 'win32', client, name === 'Home' ? root : undefined), name);
    assert.equal(invalidRoot({ APPDATA: 'C:\\profiles', SystemRoot: 'D:/Windows', [name]: '\\\\server\\share' }, 'win32', client), undefined);
    options.platform = client ? 'linux' : 'win32';
    const base = client ? home : 'C:\\profiles';
    for (const value of ['relative', `${base}\0`, `${base}\n`, `${base}\r`]) {
      options.environment = { [name]: value };
      options.home = name === 'Home' ? value : home;
      assert.match(await cli(['install', '--client', client ?? 'cursor'], 1), new RegExp(`${name}.*absolute`));
    }
  }
  options.platform = 'linux';
  for (const invalid of [
    ['unknown'], ['install'], ['install', '--client', 'unknown'], [...args, '--token', key],
    [...args, key], [...args, '--client', 'codex'], ['uninstall', '--client', 'cursor', '--base-url', 'https://example.org'],
    ...['file:///a', 'http://example.org', 'http://localhost', `https://${key}@example.org`].map((url) => [...args, '--base-url', url]),
  ]) assert.match(await cli(invalid, 1), /^Usage:/);
  for (const chunks of [[], [`${key}\nextra`], [key, '\r\n', '\nsecond\n'], [key, '\n'.repeat(4096)]]) await cli(args, 1, Readable.from(chunks));
  await cli([...args, '--base-url', `https://example.org/${key}`], 1);
  const path = join(home, '.cursor', 'mcp.json'), raw = [];
  assert.deepEqual([existsSync(join(home, '.cursor')), calls.length, requests.length], [false, 0, 0]);
  options.run = (_, [action]) => { if (action === 'store') throw new Error(key); return key; };
  const stdin = Object.assign(Readable.from([`${key}\rignored`]), { isTTY: true, isRaw: false, setRawMode: (value) => raw.push(value) });
  assert.match(await cli(args, 1, stdin), /LUCY_MEMORY_TOKEN/);
  assert.deepEqual([raw, existsSync(path), requests.length], [[true, false], false, 0]);
});
test('stdio lookup requires explicit opt-in and never overrides an environment token', async (t) => {
  const { calls, options } = fixture(t), env = { LUCY_MEMORY_PERMISSIONS: 'memory:read', LUCY_MEMORY_BASE_URL: 'https://example.org' }, source = { ...env, ...markers };
  await assert.rejects(loadStdioConfig(env, options), { code: 'CONFIGURATION_ERROR' });
  assert.equal((await loadStdioConfig({ ...source, LUCY_MEMORY_TOKEN: 'override' }, options)).token, 'override');
  for (const name of ['APPDATA', 'SystemRoot'])
    await assert.rejects(loadStdioConfig({ ...source, [name]: 'relative' }, { ...options, platform: 'win32' }), /absolute/);
  for (const id of [undefined, 'cursor', `../${account}`, `${account}\n`, `${account}0`, account.toUpperCase()])
    await assert.rejects(loadStdioConfig({ ...source, LUCY_MEMORY_TOKEN_ACCOUNT: id }, options), { code: 'SECURE_STORE_ERROR' });
  assert.equal(calls.length, 0);
  options.run = () => { throw new Error(key); };
  await assert.rejects(loadStdioConfig(source, options), { code: 'SECURE_STORE_ERROR', message: /LUCY_MEMORY_TOKEN/ });
});
test('failed read-only check keeps the registration, hides details and suggests retry', async (t) => {
  const { json, options, cli } = fixture(t);
  options.environment.LUCY_MEMORY_ALLOW_INSECURE_LOOPBACK = 'true';
  let endpoint, locked;
  options.fetchImpl = (url) => { endpoint = url; locked = existsSync(`${json}.lucy.lock`); throw new Error(key); };
  assert.match(await cli(['install', '--client', 'claude', '--base-url', 'http://127.0.0.1:9000'], 1), /Recall: failed.*retry/);
  assert.match(endpoint, /\/recall$/);
  assert.deepEqual([locked, JSON.parse(read(json)).mcpServers.lucy.env.LUCY_MEMORY_ALLOW_INSECURE_LOOPBACK], [false, 'true']);
});
