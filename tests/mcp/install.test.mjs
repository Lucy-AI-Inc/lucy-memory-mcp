import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import test from 'node:test';
import YAML from 'yaml';
import { editYaml } from '../../src/mcp/client-config.mjs';
import { loadStdioConfig } from '../../src/mcp/config.mjs';
import { runInstaller } from '../../src/mcp/install.mjs';
import { invalidRoot, secureStore } from '../../src/mcp/secure-store.mjs';

const key = 'test-token', ciphertext = '01000000abcdefff', account = `claude-${'a'.repeat(24)}`, read = (path) => readFileSync(path, 'utf8');
const markers = { LUCY_MEMORY_TOKEN_SOURCE: 'keychain', LUCY_MEMORY_TOKEN_ACCOUNT: account }, managed = JSON.stringify({ env: markers });

function fixture(t, platform = 'linux') {
  const home = mkdtempSync(join(tmpdir(), 'lucy-install-')).replace(/^\//, '//'); // Simulate UNC on POSIX.
  t.after(() => rmSync(home, { recursive: true, force: true }));
  let macKey;
  const calls = [], requests = [], options = { home, platform, signals: new EventEmitter(), environment: { APPDATA: `${home}/app data` },
    run(file, args, input) {
      calls.push({ file, args, input });
      if (args[0] === 'find-generic-password') return macKey;
      if (args[0] === 'delete-generic-password') macKey = undefined;
      if (args[0] === '-i') macKey = key;
      if (args[0] === 'lookup' || input === ciphertext) return key;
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

const configs = { claude: '.claude.json', cursor: '.cursor/mcp.json', codex: '.codex/config.toml', hermes: '.hermes/config.yaml' };
for (const [platform, client] of [['linux', 'cursor'], ['darwin', 'claude'], ['win32', 'cursor'], ['linux', 'codex'],
  ['linux', 'hermes'], ['darwin', 'hermes'], ['win32', 'hermes']]) {
  test(`${platform}: install, load and uninstall ${client} without disclosing the key`, async (t) => {
    const { home, calls, requests, options, cli } = fixture(t, platform), clear = platform === 'linux' ? 'clear' : 'delete-generic-password';
    const path = join(home, configs[client]);
    const install = ['install', '--client', client], uninstall = ['uninstall', '--client', client], windows = platform === 'win32';
    if (client === 'cursor') Object.assign(options.environment, { CLAUDE_CONFIG_DIR: 'relative', CODEX_HOME: 'relative', HERMES_HOME: 'relative' });
    assert.deepEqual([await cli(uninstall), existsSync(path)], ['', false]);
    if (!windows) assert.equal(calls[0].args[0], clear);
    assert.equal(await cli(install), 'Recall: passed.\n');
    const first = read(path);
    assert.ok(!first.includes(key));
    if (process.platform !== 'win32') assert.equal(statSync(path).mode & 0o777, 0o600);
    const env = client === 'codex' ? Object.fromEntries([...first.matchAll(/^(LUCY_\w+) = "([^"]+)"/gm)].map(([, k, v]) => [k, v]))
      : client === 'hermes' ? YAML.parse(first).mcp_servers.lucy.env : JSON.parse(first).mcpServers.lucy.env;
    const { LUCY_MEMORY_BASE_URL: url, LUCY_MEMORY_PERMISSIONS: permissions, LUCY_MEMORY_TOKEN_ACCOUNT: account } = env;
    assert.deepEqual([url, permissions, env.LUCY_MEMORY_TOKEN], ['https://www.trylucy.ai', 'memory:read,memory:propose', undefined]);
    assert.match(account, new RegExp(`^${client}-[a-f0-9]{24}$`));
    assert.deepEqual([await cli(install), read(path), requests.length], ['Recall: passed.\n', first, 2]);
    for (const { url, request } of requests) {
      assert.match(url, /^https:\/\/www\.trylucy\.ai\/.*\/recall$/);
      assert.equal(request.headers.authorization, `Bearer ${key}`);
    }
    assert.equal((await loadStdioConfig({ ...options.environment, ...env }, options)).token, key);
    const store = calls.at(-3), lookup = calls.at(-1);
    const file = join(options.environment.APPDATA, 'lucy-memory-mcp', `${account}.dpapi`);
    if (platform === 'darwin') {
      assert.deepEqual([store.args, lookup.args[0]], [['-i'], 'find-generic-password']);
      assert.match(store.input, / -U /);
      assert.match(store.input, new RegExp(`-a ${account} -X ${Buffer.from(key).toString('hex')}\n$`));
    } else if (windows) {
      assert.match(store.file, /powershell\.exe$/);
      assert.deepEqual([store.input, read(file), lookup.input], [key, ciphertext, ciphertext]);
    } else assert.deepEqual([store.file, store.input, lookup.args[0]], ['secret-tool', key, 'lookup']);
    if (!windows) assert.equal(lookup.args.at(-1), account);
    await cli(uninstall);
    const after = read(path), count = calls.length, cleared = calls.at(windows ? -1 : -2).args[0];
    if (client === 'codex') assert.equal(after, '');
    else if (client === 'hermes') assert.deepEqual(YAML.parse(after), { mcp_servers: {} });
    else assert.deepEqual(JSON.parse(after).mcpServers, {});
    if (windows) assert.equal(existsSync(file), false);
    else assert.equal(cleared, clear);
    if (windows) writeFileSync(file, ciphertext);
    assert.deepEqual([await cli(uninstall), read(path), windows ? existsSync(file) : calls[count].args.at(-1)], ['', after, windows ? false : account]);
    const argv = JSON.stringify(calls.map(({ file, args }) => [file, args]));
    assert.ok(!argv.includes(key) && !argv.includes(Buffer.from(key).toString('hex')));
    if (windows) {
      options.run = (_, args, input) => input === key ? ciphertext : 'wrong-key';
      assert.match(await cli(install, 1), /Cannot access the secure store/);
      assert.deepEqual([existsSync(file), read(path), requests.length], [false, after, 2]);
    }
  });
}
for (const platform of ['win32', 'linux']) test(`${platform}: reinstall refuses a different base URL before store access`, async (t) => {
  const { cli, json, calls, requests } = fixture(t, platform), args = ['install', '--client', 'claude'];
  await cli([...args, '--base-url', 'https://example.org/old']);
  const original = read(json);
  calls.length = requests.length = 0;
  assert.match(await cli([...args, '--base-url', 'https://example.org/new'], 1, Readable.from(['new-key'])), /base URL.*uninstall/i);
  assert.deepEqual([read(json), calls, requests], [original, [], []]);
  if (platform === 'win32') {
    const config = JSON.parse(original);
    config.mcpServers.lucy.env.lucy_memory_base_url = 'https://example.org/new';
    const duplicate = JSON.stringify(config);
    writeFileSync(json, duplicate);
    assert.match(await cli([...args, '--base-url', 'https://example.org/old'], 1), /uninstall/i);
    assert.deepEqual([read(json), calls, requests], [duplicate, [], []]);
  }
});
test('Windows refuses duplicate env and ownership fields or conflicting aliases in either order before store access', async (t) => {
  const { cli, json, calls } = fixture(t, 'win32');
  await cli(['install', '--client', 'claude']);
  const valid = read(json), { env } = JSON.parse(valid).mcpServers.lucy;
  const cases = ['env', ...Object.keys(markers)].map((field) => [valid.replace(`"${field}":`, `"${field}":{},"${field}":`), /config/]);
  calls.length = 0;
  for (const [name, other] of [['LUCY_MEMORY_TOKEN_ACCOUNT', account], ['LUCY_MEMORY_TOKEN_SOURCE', 'other']]) {
    const { [name]: value, ...rest } = env;
    const aliases = [[name.toLowerCase(), value], [name.replace('LUCY', 'Lucy'), other]];
    for (const order of [aliases, aliases.toReversed()])
      cases.push([JSON.stringify({ mcpServers: { lucy: { env: { ...rest, ...Object.fromEntries(order) } } } }), /not managed/]);
  }
  for (const [text, message] of cases) for (const action of ['install', 'uninstall']) {
    writeFileSync(json, text);
    assert.match(await cli([action, '--client', 'claude'], 1), message);
    assert.deepEqual([read(json), calls], [text, []]);
  }
});
for (const platform of ['win32', 'linux']) test(`${platform}: reinstall matches conflicting env keys by platform`, async (t) => {
  const { cli, json } = fixture(t, platform), args = ['install', '--client', 'claude'];
  await cli(args);
  const config = JSON.parse(read(json)), env = config.mcpServers.lucy.env;
  const mixed = { lucy_memory_token: 'old', Lucy_Memory_Transport_Module: 'old',
    lucy_memory_token_account: platform === 'win32' ? env.LUCY_MEMORY_TOKEN_ACCOUNT : 'old',
    lucy_memory_token_source: platform === 'win32' ? env.LUCY_MEMORY_TOKEN_SOURCE : 'old',
    lucy_memory_base_url: platform === 'win32' ? 'https://WWW.trylucy.ai:443/' : 'https://example.org',
    lucy_memory_permissions: 'memory:read', lucy_memory_allow_insecure_loopback: 'true' };
  env.LUCY_MEMORY_ALLOW_INSECURE_LOOPBACK = 'false';
  const expected = { ...env, EXTRA: 'keep', ...(platform === 'linux' && mixed) };
  Object.assign(env, mixed, { EXTRA: 'keep', LUCY_MEMORY_TOKEN: 'old', LUCY_MEMORY_TRANSPORT_MODULE: 'old' });
  writeFileSync(json, JSON.stringify(config));
  if (platform === 'win32') {
    assert.match(await cli(args, 1), /LUCY_MEMORY_PERMISSIONS/);
    env.lucy_memory_permissions = env.LUCY_MEMORY_PERMISSIONS;
    writeFileSync(json, JSON.stringify(config));
  }
  await cli(args);
  assert.deepEqual(JSON.parse(read(json)).mcpServers.lucy.env, expected);
});
for (const platform of ['win32', 'linux']) test(`${platform}: reinstall preserves read-only permissions and refuses invalid values`, async (t) => {
  const { cli, json, calls } = fixture(t, platform), args = ['install', '--client', 'claude'];
  await cli(args);
  const original = read(json).replace('memory:read,memory:propose', 'memory:read');
  writeFileSync(json, platform === 'win32' ? original.replace(/LUCY_MEMORY_\w+/g, (key) => key.toLowerCase()) : original);
  await cli(args);
  assert.deepEqual(JSON.parse(read(json)), JSON.parse(original));
  calls.length = 0;
  const config = JSON.parse(original), env = config.mcpServers.lucy.env;
  for (const value of ['memory:write', 'memory:read,memory:read', ['memory:read'], undefined]) {
    env.LUCY_MEMORY_PERMISSIONS = value;
    const invalid = JSON.stringify(config);
    writeFileSync(json, invalid);
    assert.match(await cli(args, 1), /LUCY_MEMORY_PERMISSIONS/);
    assert.deepEqual([read(json), calls], [invalid, []]);
  }
});
for (const action of ['lookup', 'clear']) test(`macOS ${action}: exit 44 can indicate a missing item but never confirms deletion`, async (t) => {
  const missing = 'security: SecKeychainSearchCopyNext: El elemento no se encuentra en el llavero.\n';
  let stderr = missing, code = 44;
  t.mock.method(childProcess, 'execFile', (_, args, options, done) =>
    ({ stdin: new PassThrough().on('finish', () => done({ code }, '', stderr)) }));
  if (action === 'lookup') assert.equal(await secureStore(action, account, { platform: 'darwin' }), undefined);
  else await assert.rejects(secureStore(action, account, { platform: 'darwin' }), { code: 'SECURE_STORE_ERROR' });
  for ([code, stderr] of [[44, ''], [44, 'security: search failed'], [44, `security: search failed\n${missing}`], [1, missing]])
    await assert.rejects(secureStore(action, account, { platform: 'darwin' }), { code: 'SECURE_STORE_ERROR' });
});
test('macOS: a false miss cannot replace or roll back an existing key', async (t) => {
  const { options, cli, json, requests } = fixture(t, 'darwin');
  delete options.run;
  const actions = [];
  let update, error;
  t.mock.method(childProcess, 'execFile', (_, [action], opts, done) => {
    actions.push(action);
    const stdin = new PassThrough();
    stdin.on('finish', () => {
      if (action !== '-i') return done({ code: 44 }, '', 'security: SecKeychainSearchCopyNext: Item not found.\n');
      update = stdin.read().toString().includes(' -U ');
      done(error, '', `security: SecKeychainItemCreateFromContent: Duplicate ${key}\n`);
    });
    return { stdin };
  });
  for (error of [{ code: 45 }, null]) {
    actions.length = 0;
    assert.match(await cli(['install', '--client', 'claude'], 1), /secure store/);
    assert.deepEqual([actions, update, existsSync(json), requests], [['find-generic-password', '-i'], false, false, []]);
  }
});
test('macOS: verify writes, rollback and uninstall even when the helper reports success or absence', async (t) => {
  const { options, cli, json, requests } = fixture(t, 'darwin'), install = ['install', '--client', 'claude'];
  const run = options.run;
  options.run = () => undefined;
  assert.match(await cli(install, 1), /secure store/);
  assert.deepEqual([existsSync(json), requests], [false, []]);
  options.run = (file, args, input) => args[0] === 'delete-generic-password' ? '' : run(file, args, input);
  options.writeConfig = () => { throw new Error(key); };
  assert.match(await cli(install, 1), /Could not restore/);
  assert.match(await cli(['uninstall', '--client', 'claude'], 1), /Rerun uninstall.*Keychain Access/);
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
  await cli(['install', '--client', 'claude', '--base-url', 'https://EXAMPLE.org:443/']);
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
const codex = ['install', '--client', 'codex'], removeCodex = ['uninstall', '--client', 'codex'];
test('Codex validates config before reading a piped key or taking the lock', async (t) => {
  const { home, cli } = fixture(t), dir = join(home, '.codex'), path = join(dir, 'config.toml'), lock = `${path}.lucy.lock`;
  const stdin = Readable.from([key]);
  assert.match(await cli(codex, 1, Readable.from([])), /non-empty API key/);
  assert.equal(existsSync(dir), false);
  mkdirSync(dir);
  writeFileSync(path, '[broken');
  assert.match(await cli(codex, 1, stdin), /Invalid or unsupported TOML/);
  assert.deepEqual([stdin.readableDidRead, existsSync(lock)], [false, false]);
  writeFileSync(lock, 'held');
  writeFileSync(path, '[mcp_servers.lucy]\ncommand = "node"');
  assert.match(await cli(codex, 1, stdin), /not managed/);
  assert.deepEqual([stdin.readableDidRead, read(lock)], [false, 'held']);
  rmSync(lock);
  writeFileSync(path, '');
  assert.equal(await cli(codex, 0, stdin), 'Recall: passed.\n');
});
test('Codex on Linux forwards session names and preserves equivalent values and comments byte-for-byte', async (t) => {
  const { home, options, cli } = fixture(t), path = join(home, '.codex', 'config.toml');
  options.environment.DBUS_SESSION_BUS_ADDRESS = 'unix:path=/private/bus';
  await cli(codex);
  const installed = read(path), session = 'env_vars = ["DBUS_SESSION_BUS_ADDRESS","XDG_RUNTIME_DIR","DISPLAY"]';
  assert.ok(installed.includes(session) && !installed.includes(options.environment.DBUS_SESSION_BUS_ADDRESS));
  const formatted = installed.replace(/^args = \[(.*)\]$/m, 'args = [\n  $1, # executable\n] # keep')
    .replace('"keychain"', "'keychain'").replace(session, "env_vars = [\n  'DISPLAY', # fallback\n  'XDG_RUNTIME_DIR',\n  'DBUS_SESSION_BUS_ADDRESS'\n]");
  writeFileSync(path, formatted + '  LUCY_MEMORY_TOKEN = "old#value" # keep this\nLUCY_MEMORY_TRANSPORT_MODULE = "old"# and this');
  await cli(codex);
  assert.equal(read(path), formatted + '  # keep this\n# and this');
  writeFileSync(path, formatted.replace(/^  ".*", # executable/m, "  'old/bin.mjs', # executable"));
  await cli(codex);
  assert.equal(read(path), formatted);
  writeFileSync(path, installed.replace(session + '\n', ''));
  await cli(codex);
  assert.ok(read(path).includes(session));
});
test('Codex resizes args without changing surrounding comments or whitespace', async (t) => {
  const { home, cli } = fixture(t), path = join(home, '.codex', 'config.toml');
  await cli(codex);
  const installed = read(path), bin = installed.match(/^args = \[(.*)\]$/m)[1];
  const config = (args) => installed.replace(/^args = .*$/m, () => `startup_timeout_ms = 500\nargs = [\n  # executable\n  ${args}] # keep`);
  for (const [before, after] of [
    ['', bin],
    ['"old", # path\n  "extra" # option\n', `${bin} # path\n   # option\n`],
    ['"old", # path\n  "one", "two", # options\n', `${bin}, # path\n    # options\n`],
  ]) {
    writeFileSync(path, config(before));
    await cli(codex);
    assert.equal(read(path), config(after));
  }
});
test('Codex edits only managed fields and preserves TOML statements, comments, BOM, CRLF and mode', async (t) => {
  const { home, options, cli } = fixture(t), path = join(home, 'config.toml');
  options.environment.CODEX_HOME = home;
  const before = '\uFEFF# profile\r\nmodel = "\\U0010FFFF"\r\n"mcp_servers.lucy" = 42\r\n'
    + 'note = """basic\\\r\n   continued \\"""\r\n[mcp_servers.lucy]\r\n"""\r\n'
    + "literal = '''\r\n[mcp_servers.lucy.env]\r\n'''\r\n\r\n"
    + 'mcp_servers."other.server".args = [\r\n  { a.b = 1 }, # keep\r\n]\r\n';
  const after = "# next\r\n[mcp_servers.lucy2]\r\ncommand = 'keep'\r\n[[examples]]\r\nid = 1\r\n[[examples]]\r\nid = 2\r\n";
  writeFileSync(path, before + after, { mode: 0o640 });
  const mode = statSync(path).mode, args = [...codex, '--base-url', 'https://example.org/a"\x7fb'];
  await cli(args);
  const installed = read(path);
  assert.ok(installed.startsWith(before + after + '[mcp_servers.lucy]\r\n'));
  assert.ok(installed.includes(`command = ${JSON.stringify(process.execPath)}\r\n`));
  assert.ok(installed.includes('LUCY_MEMORY_BASE_URL = "https://example.org/a\\"\\u007Fb"\r\n'));
  assert.doesNotMatch(installed, /(?<!\r)\n/);
  const [, env] = installed.split('[mcp_servers.lucy.env]\r\nLUCY_MEMORY_TOKEN_SOURCE');
  const header = `['mcp_servers' . "lu\\u0063y"] # keep\r\n`, extra = 'enabled = false\r\nrequired = true\r\ncwd = "work"\r\n'
    + 'startup_timeout_sec = 1.5\r\ntool_timeout_sec = 2\r\nenabled_tools = ["read"]\r\ndisabled_tools = ["test"]\r\n';
  const modified = before + header + extra + 'env_vars = ["LANG","DISPLAY","DISPLAY"]\r\n'
    + 'args = [\r\n "old", "extra",\r\n] # args\r\n\r\n' + after
    + '[mcp_servers.lucy.env]\r\n# local\r\nEXTRA = "keep"\r\nLUCY_MEMORY_TOKEN_SOURCE' + env.replace(',memory:propose', '')
    + 'LUCY_MEMORY_TOKEN = "old"\r\nLUCY_MEMORY_TRANSPORT_MODULE = "old"\r\nLUCY_MEMORY_ALLOW_INSECURE_LOOPBACK = "true"\r\n';
  writeFileSync(path, modified);
  await cli(args);
  const updated = read(path);
  assert.ok(updated.startsWith(before + header) && updated.includes(extra) && updated.includes(' # args\r\n\r\n' + after));
  assert.ok(updated.includes('env_vars = ["DBUS_SESSION_BUS_ADDRESS","XDG_RUNTIME_DIR","LANG","DISPLAY",]\r\n'));
  assert.ok(updated.includes('# local\r\nEXTRA = "keep"\r\n') && updated.includes('LUCY_MEMORY_PERMISSIONS = "memory:read"'));
  assert.match(updated, /LUCY_MEMORY_ALLOW_INSECURE_LOOPBACK = "false"/);
  assert.doesNotMatch(updated, /"old"|"extra"|(?<!\r)\n/);
  assert.deepEqual([await cli(args), read(path)], ['Recall: passed.\n', updated]);
  assert.deepEqual([await cli(removeCodex), read(path), statSync(path).mode], ['', before + '\r\n' + after + '# local\r\n', mode]);
  const unterminated = 'model = "keep"';
  writeFileSync(path, unterminated);
  await cli(codex);
  assert.deepEqual([await cli(removeCodex), read(path)], ['', unterminated]);
});
test('Codex preserves multiline inline tables and edits only managed env values', async (t) => {
  const { home, options, cli } = fixture(t), path = join(home, 'config.toml');
  options.environment.CODEX_HOME = home;
  const before = '[mcp_servers.other]\ncommand = "node"\nenv = { # keep\n  LANG = "C",\n  TZ = "UTC", # zone\n}\n';
  writeFileSync(path, before);
  await cli(codex);
  const [server, env] = read(path).split('[mcp_servers.lucy.env]\n');
  assert.ok(server.startsWith(before));
  const inline = server + 'env = {\n  EXTRA = "\\e\\x41", # keep\n  LUCY_MEMORY_ALLOW_INSECURE_LOOPBACK = "false",\n  '
    + env.trimEnd().replaceAll('\n', ',\n  ') + ',\n}\n';
  writeFileSync(path, inline);
  await cli(codex);
  assert.equal(read(path), inline);
  writeFileSync(path, inline.replace('EXTRA', 'LUCY_MEMORY_TOKEN = "old",EXTRA').replace('"false"', '"true"'));
  await cli(codex);
  assert.equal(read(path), inline);
  writeFileSync(path, inline.replace(/}\n$/, '  LUCY_MEMORY_TOKEN = "old", # token\n  # local\n  LUCY_MEMORY_TRANSPORT_MODULE = "old" # module\n}\n'));
  await cli(codex);
  assert.equal(read(path), inline.replace(/}\n$/, '   # token\n  # local\n   # module\n}\n'));
  assert.deepEqual([await cli(removeCodex), read(path)], ['', before]);
});
test('Codex preserves nested inline tables, times and dotted keys alongside an explicit parent', async (t) => {
  const { home, options, cli } = fixture(t), path = join(home, 'config.toml');
  options.environment.CODEX_HOME = home;
  for (const text of [
    'schedule = { times = [07:32, 12:00:60.01, 1979-05-27T07:32-08:00], # keep\n nested = {\n x = 1,\n },\n}\n',
    '[mcp_servers.other]\ncommand = "node"\nenv.LANG = "C"\nenv.TZ = "UTC"\n',
    '[mcp_servers.other.env]\nLANG = "C"\n[mcp_servers.other]\ncommand = "node"\n[mcp_servers]\nthird.command = "node"\nthird.env = { LANG = "C" }\n',
  ]) {
    writeFileSync(path, text);
    await cli(codex);
    assert.ok(read(path).startsWith(text));
    assert.deepEqual([await cli(removeCodex), read(path)], ['', text]);
  }
});
const invalidCodexEnv = ['"LUCY_MEMORY_TOKEN=other" = "foo"', '"" = "foo"', '"BAD\\u0000" = "foo"', 'BAD = "\\u0000"'];
test('Codex refuses invalid, ambiguous and unmanaged TOML before touching credentials', async (t) => {
  const { home, options, cli, calls, requests } = fixture(t), path = join(home, 'config.toml');
  options.environment.CODEX_HOME = home;
  writeFileSync(path, '');
  await cli(codex);
  const valid = read(path), id = calls.at(-1).args.at(-1);
  calls.length = requests.length = 0;
  async function refuse(text, message, actions = [codex, removeCodex]) {
    writeFileSync(path, text);
    for (const args of actions) {
      assert.match(await cli(args, 1), message, text);
      assert.deepEqual([read(path), calls, requests], [text, [], []]);
    }
  }
  for (const server of ['other', 'lucy']) {
    const parent = `[mcp_servers.${server}.env]\nLANG = "C"\n[mcp_servers]\n`;
    for (const key of [`${server}.command = "node"`, `${server}.options = { x = 1 }`, `"${server}" = { command = "node" }`])
      await refuse(parent + key, /Invalid or unsupported TOML/);
  }
  for (const text of [
    'a = "bad\\q"', 'a = """\\uD800"""', 'a = "\\U00110000"', "a = '''missing", 'a = """missing', 'a = "missing',
    'a = { b\n= 1 }', 'a = { b =\n1 }', 'a = { b # c\n= 1 }', 'a = { b = # c\n1 }',
    'a = { k = 1,\n # duplicate\n "\\x6b" = 2,\n}', 'a = { k = 1\n b = 2 }', 'a = "\\x0"', 'a = 24:00', 'a = 1979-05-27T07:32+24:00',
    `a = ${'['.repeat(81)}1${']'.repeat(81)}`, `${'a.'.repeat(80)}a = 1`, '[[mcp_servers.other]]', 'mcp_servers.other = 1',
    'a = [1,\n', 'a = { k = 1, k = 2 }', 'a = 1 garbage', '[broken', '[a.]', '[[mcp_servers]]', 'mcp_servers = { lucy = {} }',
    '[[mcp_servers.lucy]]', '[[mcp_servers.lucy.env]]', `${valid}[mcp_servers."lucy"]`, `${valid}["mcp_servers".lucy.env]`,
    `${valid}"LUCY_MEMORY_TOKEN_SOURCE" = "keychain"`,
  ]) await refuse(text, /TOML/);
  for (const text of ['[mcp_servers.lucy]\ncommand = "node"', 'mcp_servers.lucy = {}', `[mcp_servers]\n"lu\\u0063y".command = "node"\n${valid}`,
    `mcp_servers.lucy.env.x = 1\n${valid}`, '[mcp_servers.lucy]\nenv = {}', '[mcp_servers.lucy]\nenv.x = 1',
    `${valid}[mcp_servers.lucy.extra]`, valid.replace(id, 'bad'), valid.replace('keychain', 'other')]) await refuse(text, /not managed/);
  const [server, env] = valid.split('[mcp_servers.lucy.env]\n');
  for (const field of invalidCodexEnv) {
    await refuse(`${valid}${field}\n`, /not managed/);
    await refuse(`${server}env = {\n${field},\n${env.replaceAll('\n', ',\n')}}`, /not managed/);
  }
  for (const value of ['123', '[123]', '[{ name = "LANG" }]', '[{ name = "LANG", source = "bad" }]', '[""]',
    '["LANG", "1BAD"]', '["BAD-NAME"]', '["LUCY_MEMORY_TOKEN"]', '["LUCY_MEMORY_TRANSPORT_MODULE"]'])
    await refuse(valid.replace(/^env_vars = .*$/m, `env_vars = ${value}`), /not managed/);
  await refuse(valid.replace(id, account), /another profile/);
  await refuse(valid.replace('memory:read', 'memory:write'), /LUCY_MEMORY_PERMISSIONS/, [codex]);
  await refuse(valid, /base URL.*uninstall/i, [[...codex, '--base-url', 'https://example.org']]);
});
test('Codex on Windows refuses incompatible fields and conflicting aliases before store access and normalizes env keys', async (t) => {
  const { home, cli, calls, options } = fixture(t, 'win32'), path = join(home, '.codex', 'config.toml');
  await cli(codex);
  const valid = read(path), lower = valid.replace(/LUCY_MEMORY_\w+/g, (key) => key.toLowerCase());
  const file = join(options.environment.APPDATA, 'lucy-memory-mcp', `${valid.match(/codex-[a-f0-9]{24}/)[0]}.dpapi`);
  assert.doesNotMatch(valid, /env_vars/);
  calls.length = 0;
  for (const text of [valid + 'EXTRA = true\n', valid + 'LUCY_MEMORY_TOKEN = ["old"]\n', valid + 'EXTRA.x = "nested"\n',
    ...invalidCodexEnv.map((field) => `${valid}${field}\n`),
    valid + '[mcp_servers.lucy.http_headers]\n', valid + '[mcp_servers.lucy.env.EXTRA]\n',
    valid.replace(/^command = .*$/m, 'command = false'), valid.replace(/^command = .*$/m, 'command = "no\\u0000de"'),
    valid.replace(/^args = .*$/m, 'args = "bin"'),
    valid.replace(/^args = .*$/m, 'args = ["bin", 1]'),
    ...['url = "https://example.org"', 'bearer_token_env_var = "TOKEN"', 'http_headers = {}', 'env_http_headers.X = "HEADER"',
      'cwd = false', 'cwd = "work\\u0000dir"', 'enabled = "false"', 'required = 1', 'enabled_tools = 1', 'disabled_tools = ["read", false]',
      'startup_timeout_sec = "1"', 'startup_timeout_ms = true', 'startup_timeout_ms = 1.0', 'startup_timeout_ms = -1',
      'tool_timeout_sec = 1979-05-27', 'tool_timeout_sec = -1', 'startup_timeout_sec = 1e20', 'tool_timeout_sec = nan',
      'auth = {}', 'oauth = {}', 'custom = true', 'env_vars = ["Lucy_Memory_Token"]', 'env_vars = ["lucy_memory_transport_module"]',
      'env_vars = ["lucy_memory_base_url"]', 'env_vars = ["Lucy_Memory_Permissions"]', 'env_vars = ["Lucy_Memory_Token_Source"]',
      'env_vars = ["lucy_memory_token_account"]', 'env_vars = ["lucy_memory_allow_insecure_loopback"]', 'env_vars = ["LUCY_MEMORY_BASE_URL"]']
      .map((field) => valid.replace('command =', `${field}\ncommand =`))]) {
    writeFileSync(path, text);
    assert.match(await cli(codex, 1, Readable.from(['new-key'])), /not managed/);
    assert.match(await cli(removeCodex, 1), /not managed/);
    assert.deepEqual([read(path), read(file), calls], [text, ciphertext, []]);
  }
  for (const [name, value, error] of [['Token_Source', 'other', /not managed/], ['Token_Account', account, /not managed/],
    ['Permissions', 'memory:read', /PERMISSIONS/], ['Base_Url', 'https://example.org', /base URL/]]) {
    const text = `${lower}Lucy_Memory_${name} = "${value}"\n`;
    writeFileSync(path, text);
    assert.match(await cli(codex, 1), error);
    if (name.startsWith('Token')) assert.match(await cli(removeCodex, 1), error);
    assert.deepEqual([read(path), read(file), calls], [text, ciphertext, []]);
  }
  writeFileSync(path, lower + 'Lucy_Memory_Token = "old"\nlucy_memory_transport_module = "old"\n');
  assert.deepEqual([await cli(codex), read(path)], ['Recall: passed.\n', valid]);
  const [server, env] = lower.split('[mcp_servers.lucy.env]\n');
  writeFileSync(path, `${server}env = {${env.trimEnd().replaceAll('\n', ',')}}\n`);
  await cli(codex);
  assert.deepEqual([await cli(removeCodex), read(path)], ['', '']);
});
const hermes = ['install', '--client', 'hermes'], removeHermes = ['uninstall', '--client', 'hermes'];
const hermesEntry = { command: 'new', args: ['bin'], env: { ...markers,
  LUCY_MEMORY_BASE_URL: 'https://example.org', LUCY_MEMORY_PERMISSIONS: 'memory:read' } };
test('Hermes edits only managed YAML fields, preserving comments, BOM, CRLF and mode', async (t) => {
  const { home, options, cli } = fixture(t), path = join(home, 'config.yaml');
  options.environment.HERMES_HOME = home;
  const before = "\uFEFF# profile\r\nprofile_id: '0001234567890123456789'\r\nmode: 0755\r\namount: 9007199254740993.00\r\n"
    + 'count: 900719925474099312345\r\nescaped: "\\u0001"\r\nmcp_servers:\r\n  other: # server\r\n'
    + "    command: keep\r\n    env: { REGION_CODE: '08' }\r\n";
  const after = '\r\n# local\r\ntheme:  dark\r\n\r\n';
  writeFileSync(path, before + after, { mode: 0o640 });
  const mode = statSync(path).mode;
  await cli(hermes);
  const installed = read(path), entry = YAML.parse(installed).mcp_servers.lucy;
  assert.ok(installed.startsWith(before) && installed.endsWith(after));
  assert.equal(entry.command, process.execPath);
  assert.match(entry.args[0], /[/\\]mcp[/\\]bin\.mjs$/);
  const extra = "      REGION_CODE: '08' # env\r\n";
  const modified = before + installed.slice(before.length, -after.length)
    .replace(/    command: .*?\r\n/, '    command: old # command\r\n    enabled: false\r\n    timeout: 42\r\n')
    .replace(/      - .*?\r\n/, '      - old # executable\r\n      - # keep me\r\n        extra # trailing\r\n').replace(',memory:propose', '')
    + extra + '      LUCY_MEMORY_TOKEN: old # note\r\n      LUCY_MEMORY_TRANSPORT_MODULE: old\r\n'
    + '      LUCY_MEMORY_ALLOW_INSECURE_LOOPBACK: "true"\r\n' + after;
  writeFileSync(path, modified);
  await cli(hermes);
  const updated = read(path);
  assert.deepEqual(YAML.parse(updated).mcp_servers.lucy, { ...entry, enabled: false, timeout: 42,
    env: { ...entry.env, REGION_CODE: '08', LUCY_MEMORY_PERMISSIONS: 'memory:read', LUCY_MEMORY_ALLOW_INSECURE_LOOPBACK: 'false' } });
  assert.ok(updated.startsWith(before) && updated.endsWith(after) && updated.includes(extra));
  assert.ok(updated.includes('# command') && updated.includes('# executable') && updated.includes('# note'));
  assert.ok(updated.includes('# keep me') && updated.includes('# trailing'));
  assert.doesNotMatch(updated, /(?<!\r)\n/);
  assert.equal(statSync(path).mode, mode);
  await cli(removeHermes);
  assert.deepEqual([read(path), statSync(path).mode], [before + after, mode]);
  options.writeConfig = () => { throw new Error('Unexpected write'); };
  for (const text of ['', '# only a comment', 'theme:  dark', 'mcp_servers: { other: {} }']) {
    writeFileSync(path, text);
    await cli(removeHermes);
    assert.equal(read(path), text);
  }
});
test('Hermes preserves YAML 1.1, document markers and block or flow siblings through reinstall and removal', async (t) => {
  const { home, cli } = fixture(t), path = join(home, configs.hermes);
  mkdirSync(join(home, '.hermes'));
  const header = '%YAML 1.1\n---\nmode: 0755 # local\n', end = '...\n\n';
  for (const [before, after = before] of [
    [header + end, header + 'mcp_servers: {}\n' + end],
    [header + 'mcp_servers:\n    other: { command: keep }\n\n' + end],
    ['{ theme: dark, mcp_servers: { other: {}, } } # keep\n\n'],
    ['mcp_servers: {} # keep\n\n'],
    ['mcp_servers:\n  other: {}'],
    ['prompt: |\n  hello', 'mcp_servers: {}\nprompt: |\n  hello'],
    ['mcp_servers:\n  other:\n    note: |\n      hello'],
  ]) {
    writeFileSync(path, before);
    await cli(hermes);
    const installed = read(path);
    assert.doesNotMatch(installed, /!/);
    assert.equal(installed.split('\n').at(-1), before.split('\n').at(-1));
    assert.equal(YAML.parse(installed).mcp_servers.lucy.command, process.execPath);
    await cli(hermes);
    assert.equal(read(path), installed);
    await cli(removeHermes);
    assert.equal(read(path), after);
  }
});
test('Hermes round-trips blank lines and comments after block scalars byte for byte', () => {
  for (const nl of ['\n', '\r\n']) {
    for (const style of ['|', '|-', '|+', '>', '>-', '>+']) {
      const original = ['mcp_servers:', '  other:', `    note: ${style}`, '      hello', '', '    # keep', ''].join(nl);
      const installed = editYaml(original, hermesEntry, account, 'linux');
      const reinstalled = editYaml(installed, hermesEntry, account, 'linux');
      assert.equal(editYaml(reinstalled, false, account, 'linux'), original);
    }
  }
});
test('Hermes preserves a non-colliding comment inside a removed server', () => {
  const before = 'mcp_servers:\n  other:\n    note: |\n      hello\n';
  const server = `  lucy:\n    # keep\n    env: ${JSON.stringify(markers)}\n`;
  assert.equal(editYaml(before + server, false, account, 'linux'), before + '    # keep\n');
});
test('Hermes uninstall keeps blank lines after strip- and clip-chomp scalars', () => {
  for (const nl of ['\n', '\r\n']) {
    for (const style of ['|-', '>-', '|', '>']) {
      const before = ['mcp_servers:', '  other:', `    note: ${style}`, '      hello', ''].join(nl);
      const after = ['', '# Display settings', 'theme: dark', ''].join(nl);
      assert.equal(editYaml(before + `  lucy: ${managed}` + nl + after, false, account, 'linux'), before + after);
    }
  }
});
test('Hermes uninstall preserves all line breaks in a preceding keep-chomp scalar', () => {
  for (const nl of ['\n', '\r\n']) {
    const before = ['mcp_servers:', '  other:', '    note: |+', '      hello', '', ''].join(nl);
    const updated = editYaml(before + `  lucy: ${managed}`, false, account, 'linux');
    assert.equal(updated, before);
    assert.equal(YAML.parse(updated).mcp_servers.other.note, 'hello\n\n');
    const single = before.slice(0, -nl.length);
    assert.equal(editYaml(single + `  lucy: ${managed}` + nl + nl, false, account, 'linux'), single);
  }
});
test('Hermes keeps blank lines and comments out of preceding block scalars on uninstall and reinstall', () => {
  for (const nl of ['\n', '\r\n']) {
    const before = ['mcp_servers:', '  other: |+', '    hello', ''].join(nl);
    for (const server of [`  lucy: ${managed}`, `  lucy:${nl}    # keep${nl}    env: ${JSON.stringify(markers)}`,
      `  lucy: ${managed}${nl}    # keep`]) {
      const updated = editYaml(before + server + nl + nl + nl + '  last: {}', false, account, 'linux');
      assert.deepEqual(YAML.parse(updated).mcp_servers, { other: 'hello\n', last: {} });
      if (server.includes('# keep')) assert.ok(updated.includes(`${nl}  # keep${nl}`));
    }
    const env = Object.entries(hermesEntry.env).map(([key, value]) => `      ${key}: "${value}"`);
    for (const token of [' old', `${nl}        # keep${nl}        old`]) {
      const text = ['mcp_servers:', '  lucy:', '    env:', '      EXTRA: |+', '        hello',
        `      LUCY_MEMORY_TOKEN:${token}`, '', ...env].join(nl);
      const updated = editYaml(text, hermesEntry, account, 'linux');
      assert.deepEqual(YAML.parse(updated).mcp_servers.lucy.env, { ...hermesEntry.env, EXTRA: 'hello\n' });
      if (token.includes('# keep')) assert.ok(updated.includes(`${nl}      # keep${nl}`));
    }
  }
});
test('Hermes uninstall keeps whitespace-only content out of explicitly indented scalars', () => {
  for (const style of ['|2', '>2']) {
    for (const content of ['', '          hello\n']) {
      const before = `mcp_servers:\n  other:\n    env:\n      EXTRA: ${style}\n${content}`;
      const updated = editYaml(before + `  lucy: ${managed}\n         \n  last: {}\n`, false, account, 'linux');
      assert.equal(updated, before + '  last: {}\n');
      assert.equal(YAML.parse(updated).mcp_servers.other.env.EXTRA, content ? '  hello\n' : '');
    }
  }
});
test('Hermes rejects edits that change the raw spelling of unrelated YAML scalars and keys', (t) => {
  const { parseDocument } = YAML;
  t.mock.method(YAML, 'parseDocument', (text, options) => parseDocument(
    text.includes('lucy:') ? text : text.replace('9007199254740992', '9007199254740993')
      .replace("'08'", '"08"').replace('true', 'True').replace('~', 'null'), options));
  for (const pair of ['count: 9007199254740992', 'count: 9007199254740992.00', "code: '08'", 'flag: true', 'empty: ~', "'08': key"]) {
    const before = `${pair}\nmcp_servers:\n  lucy: ${managed}\n`;
    assert.throws(() => editYaml(before, false, account, 'linux'), /Invalid or unsupported YAML/, pair);
  }
});
test('Hermes preserves the explicit parent indicator when editing compact server mappings', () => {
  const prefix = '? mcp_servers\n: ';
  const installed = editYaml(prefix + 'other: {}', hermesEntry, account, 'linux');
  assert.ok(installed.endsWith('other: {}'));
  assert.deepEqual(YAML.parse(installed).mcp_servers, { lucy: hermesEntry, other: {} });
  const commented = '\n  # other\n  other: {}';
  assert.equal(editYaml(prefix + `lucy: ${managed}` + commented, false, account, 'linux'), prefix + commented);
  for (const suffix of ['', '\n  other: {}']) {
    const updated = editYaml(prefix + `lucy: ${managed}` + suffix, false, account, 'linux');
    assert.equal(updated, prefix + (suffix ? 'other: {}' : '{}'));
    assert.deepEqual(YAML.parse(updated), { mcp_servers: suffix ? { other: {} } : {} });
  }
});
test('Hermes escapes control characters in base URLs in block and flow mappings', async (t) => {
  const { home, cli } = fixture(t), path = join(home, configs.hermes), url = 'https://www.trylucy.ai/\u0080';
  mkdirSync(join(home, '.hermes'));
  for (const text of ['theme: dark\n', 'mcp_servers: {}\n']) {
    writeFileSync(path, text);
    await cli([...hermes, '--base-url', url]);
    assert.equal(YAML.parse(read(path)).mcp_servers.lucy.env.LUCY_MEMORY_BASE_URL, url);
  }
});
test('Hermes handles empty profiles and quotes arbitrary paths and values without adding YAML keys', () => {
  const value = `C:\\a b\\'quoted' "file": # comment\ninjected: true\x7f\u0085\u009F\u2028\u2029\uFFFE\uFFFF`;
  const entry = { command: value, args: [value], env: { ...markers, EXTRA: value,
    LUCY_MEMORY_BASE_URL: 'https://example.org', LUCY_MEMORY_PERMISSIONS: 'memory:read' } };
  for (const text of ['', '# profile\r\n\r\n', '# profile', '{} # profile', '{ mcp_servers: {} } # profile']) {
    const first = editYaml(text, entry, account, 'linux');
    if (text) assert.match(first, /# profile/);
    assert.match(first, /\\u007F/);
    assert.deepEqual(YAML.parse(first), { mcp_servers: { lucy: entry } });
    const next = { ...entry, command: `new ${value}`, args: ['# comment', value] };
    assert.deepEqual(YAML.parse(editYaml(first, next, account, 'linux')), { mcp_servers: { lucy: next } });
  }
});
test('Hermes updates flow values without reformatting other fields or adjacent servers', () => {
  const { env } = hermesEntry;
  const extra = "REGION_CODE: '08' # keep\n  ", prefix = 'mcp_servers: {other: {}, ', suffix = ', last: {}}\n\n';
  const text = prefix + 'lucy: {timeout: 030, args: [old, extra], env: {LUCY_MEMORY_TOKEN: # keep token comment\n  "old", '
    + JSON.stringify(env).slice(1, -1) + ', ' + extra + '}}' + suffix;
  const updated = editYaml(text, hermesEntry, account, 'linux');
  assert.ok(updated.includes('# keep token comment\n'));
  assert.ok(updated.startsWith(prefix) && updated.endsWith(suffix) && updated.includes(extra) && updated.includes('timeout: 030'));
  assert.deepEqual(YAML.parse(updated).mcp_servers.lucy, { ...hermesEntry, timeout: 30, env: { ...env, REGION_CODE: '08' } });
  assert.equal(editYaml(updated, false, account, 'linux'), 'mcp_servers: {other: {}, last: {}}\n\n');
});
test('Hermes refuses invalid or unmanaged YAML before reading a key or accessing credentials', async (t) => {
  const { home, cli, calls, requests } = fixture(t), path = join(home, configs.hermes);
  await cli(hermes);
  const valid = read(path), { env } = YAML.parse(valid).mcp_servers.lucy;
  calls.length = requests.length = 0;
  async function refuse(text, message, actions = [hermes, removeHermes]) {
    writeFileSync(path, text);
    for (const args of actions) {
      const stdin = Readable.from([key]);
      assert.match(await cli(args, 1, stdin), message, text);
      assert.deepEqual([stdin.readableDidRead, read(path), calls, requests], [false, text, [], []]);
    }
  }
  for (const text of [
    `broken: [${key}`, 'a: 1\na: 2', '---\na: b\n---\n', 'other: { nested: &x value }', 'other: [*x]',
    'other: !!str text', 'other: !unknown text', '%YAML 1.3\n---\na: b', '[]', 'false', 'scalar', '1: text',
    'null', '~', 'Null', 'NULL # profile', 'other: "raw\x00"', 'other: raw\x01',
    ...['\r', '\u0085', '\u2028', '\u2029'].map((separator) => `# local${separator}theme: dark\n`),
    '<<: {mcp_servers: {lucy: {}}}', 'defaults: &d {a: b}\nother: {<<: *d}', 'other: [{<<: {a: b}}]',
    '%YAML 1.1\n---\n<<: {}', `${valid}      <<: {EXTRA: text}`,
    ...['1', 'false', 'null', '[a]', '{a: b}'].flatMap((k) => [`other: {nested: {${k}: value}}`, `other: [{${k}: value}]`]),
    '? [a, b]\n: value', 'mcp_servers: null', 'mcp_servers: []', 'mcp_servers: { false: {} }',
    `${valid}      "LUCY_MEMORY_TOKEN_SOURCE": keychain`, `${valid}  lucy: {}`, `${valid}      [a]: foo`,
  ]) await refuse(text, /^Invalid or unsupported YAML\. Check the client config and use mcp_servers\.lucy for Lucy\.\n$/);
  for (const lucy of [null, [], 'text', {}, { env: [] }, { env: null }, { env: { LUCY_MEMORY_TOKEN: key } },
    { env: { LUCY_MEMORY_TOKEN: '${LUCY_MEMORY_TOKEN}' } }, { env: { ...env, LUCY_MEMORY_TOKEN_SOURCE: undefined } },
    { env, command: false }, { env, command: 'no\0de' }, { env, args: 'bin' }, { env, args: [1] }, { env, args: ['a\0b'] },
    ...['url', 'headers', 'http_headers', 'bearer_token_env_var', 'x_lucy_memory_artifact'].map((name) => ({ env, [name]: null })),
    ...[{ 'BAD-NAME': 'bad' }, { EXTRA: true }, { EXTRA: ['nested'] }, { EXTRA: 'a\0b' }].map((vars) => ({ env: { ...env, ...vars } })),
  ]) await refuse(YAML.stringify({ mcp_servers: { lucy } }), /not managed/);
  for (const text of ['mcp_servers: { lucy }', `${valid}    1: foo`, `${valid}      1: foo`]) await refuse(text, /not managed/);
  await refuse(valid.replace(env.LUCY_MEMORY_TOKEN_ACCOUNT, `hermes-${'b'.repeat(24)}`), /another profile/);
  await refuse(valid.replace('memory:read', 'memory:write'), /LUCY_MEMORY_PERMISSIONS/, [hermes]);
  await refuse(valid, /base URL.*uninstall/i, [[...hermes, '--base-url', 'https://example.org']]);
});
test('Hermes refuses non-regular, symlinked and read-only configs before credential access', async (t) => {
  const { home, options, cli, calls } = fixture(t), path = join(home, 'config.yaml');
  options.environment.HERMES_HOME = home;
  async function refuse(message) {
    const stdin = Readable.from([key]);
    for (const args of [hermes, removeHermes]) assert.match(await cli(args, 1, stdin), message);
    assert.deepEqual([stdin.readableDidRead, calls], [false, []]);
  }
  mkdirSync(path);
  await refuse(/Cannot read/);
  rmSync(path, { recursive: true });
  if (process.platform !== 'win32') {
    const target = join(home, 'other.yaml');
    writeFileSync(target, 'theme: dark');
    symlinkSync(target, path);
    await refuse(/Cannot read/);
    assert.equal(read(target), 'theme: dark');
    rmSync(path);
  }
  writeFileSync(path, 'theme: dark');
  if (process.platform !== 'win32' && process.getuid?.() !== 0) {
    chmodSync(path, 0o460);
    await refuse(/^Client config is read-only\.\n$/);
    assert.equal(read(path), 'theme: dark');
  }
  chmodSync(path, 0o444);
  for (const platform of ['linux', 'win32']) {
    options.platform = platform;
    await refuse(/read-only/);
    assert.equal(read(path), 'theme: dark');
  }
  chmodSync(path, 0o600);
  const { ctimeMs } = statSync(path);
  await cli(removeHermes);
  assert.deepEqual([statSync(path).ctimeMs, read(path)], [ctimeMs, 'theme: dark']);
});
test('Hermes refuses a Windows ACL denying writes before credential access', { skip: process.platform !== 'win32' }, async (t) => {
  const { home, options, cli, calls } = fixture(t), path = join(home, 'config.yaml');
  options.environment.HERMES_HOME = home;
  writeFileSync(path, 'theme: dark');
  const user = childProcess.execFileSync('whoami.exe', ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8' });
  const sid = `*${user.match(/S-1-[\d-]+/)[0]}`;
  try {
    childProcess.execFileSync('icacls.exe', [path, '/deny', `${sid}:(WD)`]);
    for (const args of [hermes, removeHermes]) assert.equal(await cli(args, 1), 'Client config is read-only.\n');
    assert.deepEqual([read(path), calls], ['theme: dark', []]);
  } finally {
    childProcess.execFileSync('icacls.exe', [path, '/remove:d', sid]);
  }
});
test('Hermes on Windows refuses conflicting aliases and normalizes managed env keys', async (t) => {
  const { home, options, cli, calls } = fixture(t, 'win32'), path = join(home, configs.hermes);
  await cli(hermes);
  const valid = read(path), lower = valid.replace(/LUCY_MEMORY_\w+/g, (key) => key.toLowerCase());
  const file = join(options.environment.APPDATA, 'lucy-memory-mcp', `${YAML.parse(valid).mcp_servers.lucy.env.LUCY_MEMORY_TOKEN_ACCOUNT}.dpapi`);
  calls.length = 0;
  for (const [name, value, error] of [['Token_Source', 'other', /not managed/], ['Token_Account', account, /not managed/],
    ['Permissions', 'memory:read', /PERMISSIONS/], ['Base_Url', 'https://example.org', /base URL/]]) {
    const text = `${lower}      Lucy_Memory_${name}: ${value}\n`;
    writeFileSync(path, text);
    assert.match(await cli(hermes, 1), error);
    if (name.startsWith('Token')) assert.match(await cli(removeHermes, 1), error);
    assert.deepEqual([read(path), read(file), calls], [text, ciphertext, []]);
  }
  writeFileSync(path, lower + '      Lucy_Memory_Token: old\n      lucy_memory_transport_module: old\n');
  await cli(hermes);
  assert.equal(read(path), valid);
});
test('install and uninstall refuse invalid, unmanaged, read-only or locked configs before store access', async (t) => {
  const { calls, cli, json } = fixture(t), lock = `${json}.lucy.lock`;
  async function refuse(text, message, mode = 0o600) {
    writeFileSync(json, text, { mode });
    for (const action of ['install', 'uninstall']) {
      const output = await cli([action, '--client', 'claude'], 1);
      assert.match(output, message, text);
      if (existsSync(lock)) assert.ok(output.includes(lock));
      assert.deepEqual([read(json), calls.length], [text, 0]);
    }
  }
  const copied = `{"mcpServers":{"lucy":${managed}}}`, mismatch = /remove.*manually.*delete.*credential/i;
  if (process.platform !== 'win32') await refuse(copied, /read-only/i, 0o444);
  rmSync(json, { force: true });
  await refuse(copied, mismatch);
  for (const text of ['', '{', '[]', '{"mcpServers":null}']) await refuse(text, /config/);
  const unmanaged = ['null', '{"command":"node"}', managed.replace(account, 'bad'), managed.replace('keychain', 'other')];
  for (const value of unmanaged) await refuse(`{"mcpServers":{"lucy":${value}}}`, /lucy.*not managed/i);
  writeFileSync(lock, 'held');
  await refuse('{}', /another install is running/i);
  assert.equal(read(lock), 'held');
});
for (const signal of ['SIGINT', 'SIGTERM']) test(`${signal} during store defers exit until unlock and skips recall`, async (t) => {
  const { json, options, requests, cli } = fixture(t), lock = `${json}.lucy.lock`;
  options.run = async (_, [action]) => { if (action === 'store') options.signals.emit(signal); return key; };
  await cli(['install', '--client', 'claude'], 1);
  assert.deepEqual([existsSync(json), existsSync(lock), requests, options.signals.eventNames()], [true, false, [], []]);
});
for (const [client, variable, file] of [['claude', 'CLAUDE_CONFIG_DIR', '.claude.json'], ['codex', 'CODEX_HOME', 'config.toml'],
  ['hermes', 'HERMES_HOME', 'config.yaml']])
test(`${client} normalizes .. before following symlinks and shares the selected profile lock and account`, { skip: process.platform !== 'linux' }, async (t) => {
  const { home, options, calls, cli } = fixture(t), real = join(home, 'nested', 'real'), alias = join(home, 'alias');
  mkdirSync(real, { recursive: true });
  symlinkSync(real, alias);
  const path = join(real, 'work', file), args = ['install', '--client', client];
  options.environment[variable] = `${alias}/../alias/work`;
  await cli(args);
  const account = calls.at(-1).args.at(-1);
  assert.ok(read(path).includes(account));
  assert.equal(existsSync(join(home, 'nested', 'alias')), false);
  options.environment[variable] = join(real, 'work');
  await cli(args);
  assert.equal(calls.at(-1).args.at(-1), account);
  writeFileSync(`${path}.lucy.lock`, 'held');
  options.environment[variable] = join(alias, 'work');
  assert.match(await cli(args, 1), /another install is running/i);
});
test('Windows keeps distinct case-sensitive profile directories on separate accounts', async (t) => {
  const { home, options, cli } = fixture(t, 'win32');
  async function install(dir) {
    options.environment.CLAUDE_CONFIG_DIR = `${home}/${dir}`;
    await cli(['install', '--client', 'claude']);
    return JSON.parse(read(join(home, dir, '.claude.json'))).mcpServers.lucy.env.LUCY_MEMORY_TOKEN_ACCOUNT;
  }
  const first = await install('Work');
  assert.equal(await install('Work/.'), first);
  if (existsSync(join(home, 'work'))) return t.skip('Case-insensitive filesystem');
  assert.notEqual(await install('work'), first);
});
test('Linux rolls back when lookup returns an older key after store', async (t) => {
  const { json, options, cli, requests } = fixture(t), writes = [];
  options.run = (_, [action], input) => {
    if (action === 'store') writes.push(input);
    if (action === 'lookup') return 'old-key';
  };
  assert.match(await cli(['install', '--client', 'claude'], 1), /Cannot access the secure store/);
  assert.deepEqual([writes, existsSync(json), requests], [[key, 'old-key'], false, []]);
});
for (const client of ['claude', 'codex', 'hermes']) test(`${client}: locked keys block replacement; failed installs roll back under lock even after interruption`, async (t) => {
  const { home, options, calls, cli } = fixture(t), path = join(home, configs[client]), lock = `${path}.lucy.lock`;
  await cli(['install', '--client', client, '--base-url', 'https://www.trylucy.ai/']);
  const original = read(path);
  options.writeConfig = () => { calls.push('write'); throw new Error(key); };
  for (const [previous, search, expected, rejectStore] of [
    [undefined, 'locked', ['lookup', 'search']],
    ['old-key', '', ['lookup', ['store', key], ['store', 'old-key'], 'lookup'], true],
    [undefined, '', ['lookup', 'search', ['store', key], 'clear', 'search'], true],
    ['old-key', '', ['lookup', ['store', key], 'lookup', 'write', ['store', 'old-key'], 'lookup']],
    [undefined, '', ['lookup', 'search', ['store', key], 'lookup', 'write', 'clear', 'search']],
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
    assert.match(await cli(['install', '--client', client], 1), search || rejectStore ? /Cannot access the secure store/ : /update client config/);
    assert.deepEqual([calls, stored, read(path), existsSync(lock)], [expected, previous, original, false]);
  }
  calls.length = 0;
  await cli(['uninstall', '--client', client], 1);
  assert.deepEqual([calls, read(path)], [['write'], original]);
});
test('Claude isolates keys by profile and retries cleanup after a failed clear', async (t) => {
  const { home, options, calls, cli } = fixture(t), install = ['install', '--client', 'claude'], uninstall = ['uninstall', '--client', 'claude'];
  options.environment = { APPDATA: 'relative', SystemRoot: 'relative' };
  await cli(install);
  const first = calls.at(-1).args.at(-1), dir = join(home, 'second');
  options.environment.CLAUDE_CONFIG_DIR = dir;
  await cli(install);
  const second = calls.at(-1).args.at(-1), path = join(dir, '.claude.json'), attrs = ['service', 'lucy-memory-mcp', 'account', second];
  assert.ok(first !== second && read(path).includes(second));
  t.mock.method(options, 'run', () => { throw new Error(key); }, { times: 1 });
  assert.match(await cli(uninstall, 1), /rerun uninstall/i);
  assert.ok(!read(path).includes(second));
  await cli(uninstall);
  assert.deepEqual(calls.slice(-2).map((c) => c.args), [['clear', ...attrs], ['search', '--all', ...attrs]]);
});
for (const platform of ['linux', 'win32']) test(`${platform}: empty HERMES_HOME never selects the default profile`, async (t) => {
  const { home, options, calls, cli } = fixture(t, platform);
  options.environment.HERMES_HOME = '';
  for (const args of [hermes, removeHermes]) {
    const stdin = Readable.from([key]);
    assert.match(await cli(args, 1, stdin), /HERMES_HOME.*absolute/);
    assert.deepEqual([stdin.readableDidRead, calls, existsSync(join(home, '.hermes'))], [false, [], false]);
  }
});
test('invalid roots, arguments, piped keys and TTY store failures leave no registration', async (t) => {
  const { home, options, calls, requests, cli } = fixture(t), args = ['install', '--client', 'cursor'];
  for (const [name, client] of [['Home', 'cursor'], ['CLAUDE_CONFIG_DIR', 'claude'], ['CODEX_HOME', 'codex'],
    ['HERMES_HOME', 'hermes'], ['APPDATA'], ['SystemRoot']]) {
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
    [...args, key], [...args, '--client', 'claude'], ['uninstall', '--client', 'cursor', '--base-url', 'https://example.org'],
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
test('Windows stdio keeps case-insensitive environment lookups after loading a stored key', async (t) => {
  const { cli, json, options } = fixture(t, 'win32');
  await cli(['install', '--client', 'claude']);
  const env = new Proxy({ ...options.environment, ...JSON.parse(read(json)).mcpServers.lucy.env,
    Lucy_Memory_Timeout_Ms: '1234', lucy_memory_max_body_bytes: '512' }, {
    get: (target, name) => target[Object.keys(target).find((key) => key.toUpperCase() === name.toUpperCase())],
  });
  const config = await loadStdioConfig(env, options);
  assert.deepEqual([config.token, config.timeoutMs, config.admission.maxBodyBytes, env.LUCY_MEMORY_TOKEN], [key, 1234, 512, undefined]);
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
