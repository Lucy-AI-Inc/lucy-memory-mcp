import { createHash } from 'node:crypto';
import { closeSync, constants, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { AgentMemoryClient } from '../client/client.mjs';
import { createLucyHttpTransport } from '../client/http-transport.mjs';
import { baseUrlMismatch, editJson, editToml, editYaml, invalidPermissions, mismatch, unmanaged, writeAtomic } from './client-config.mjs';
import { McpLifecycleError } from './lifecycle.mjs';
import { invalidRoot, secureStore } from './secure-store.mjs';

export const usage = 'Usage: lucy-memory-mcp install --client <claude|cursor|codex|hermes> [--base-url <https URL>]\n       lucy-memory-mcp uninstall --client <claude|cursor|codex|hermes>';

async function readToken(stdin, stderr) {
  const { isTTY, isRaw } = stdin;
  let token = '';
  try {
    if (isTTY) { stdin.setRawMode(true); stderr.write('Lucy API key (hidden): '); }
    for await (const chunk of stdin.iterator({ destroyOnReturn: false })) {
      if (!isTTY) {
        if (token.length + chunk.length > 4096) throw new Error('Invalid input');
        token += chunk;
      } else for (const ch of chunk.toString()) {
        if (ch === '\r' || ch === '\n') return token;
        if (ch === '\b' || ch === '\x7f') token = token.slice(0, -1);
        else if (/[!-~]/.test(ch) && token.length < 2000) token += ch;
        else throw new Error('Invalid input');
      }
    }
    return isTTY ? token : /^[\r\n]*([!-~]{1,2000})[\r\n]*$/.exec(token)?.[1];
  } finally {
    stdin.pause();
    if (isTTY) { stdin.setRawMode(isRaw); stderr.write('\n'); }
  }
}

export async function runInstaller([action, ...args], {
  home = homedir(), environment = process.env, platform = process.platform, run, fetchImpl,
  stdin = process.stdin, stderr = process.stderr, signals = process, writeConfig = writeAtomic,
} = {}) {
  let failure = usage, lock, memory, interrupted = false;
  const interrupt = () => { interrupted = true; };
  function fail(message) { stderr.write(`${message}\n`); return 1; }
  try {
    const install = action === 'install', string = { type: 'string', multiple: true };
    const { values } = parseArgs({ args, options: { client: string, 'base-url': string } });
    const client = values.client?.[0], urls = values['base-url'] ?? [];
    if ((!install && action !== 'uninstall') || !['claude', 'cursor', 'codex', 'hermes'].includes(client)
        || values.client.length !== 1 || urls.length > (install ? 1 : 0)) throw new Error(usage);
    const baseUrl = urls[0] ?? 'https://www.trylucy.ai', url = new URL(baseUrl);
    if (!/^https?:\/\//i.test(baseUrl) || /[\s?#]/.test(baseUrl) || url.username || url.password) throw new Error(usage);
    const transport = createLucyHttpTransport({ baseUrl, fetchImpl, allowInsecureLoopback: environment.LUCY_MEMORY_ALLOW_INSECURE_LOOPBACK === 'true' });
    const invalid = invalidRoot(environment, platform, client, home);
    if (invalid) return fail(`${invalid} must be an absolute path without NUL or line breaks.`);
    const toml = client === 'codex', yaml = client === 'hermes', readError = 'Cannot read client config. Check file format and permissions.';
    let config;
    // Normalize parent segments before following symlinks.
    if (toml || yaml) {
      failure = readError;
      config = yaml ? join(environment.HERMES_HOME ?? join(home, '.hermes'), 'config.yaml')
        : join(environment.CODEX_HOME || join(home, '.codex'), 'config.toml');
      if (install && lstatSync(dirname(config), { throwIfNoEntry: false }))
        prepareConfig(config, join(realpathSync.native(dirname(config)), basename(config)));
    }
    failure = 'Enter a non-empty API key on one line.';
    const token = install && await readToken(stdin, stderr);
    if (install && !token) throw new Error(failure);
    if (urls.length && baseUrl.includes(token)) return fail('Do not include the API key in the base URL.');
    failure = readError;
    if (client === 'claude') {
      const custom = environment.CLAUDE_CONFIG_DIR, root = custom || home;
      const legacy = join(root, custom ? '' : '.claude', '.config.json');
      config = lstatSync(legacy, { throwIfNoEntry: false }) ? legacy : join(root, '.claude.json');
    } else if (client === 'cursor') {
      let dir = home, missing = [];
      for (; !lstatSync(dir, { throwIfNoEntry: false }); dir = dirname(dir)) {
        if (dirname(dir) === dir || basename(dir) === '..') throw new Error(failure);
        missing.unshift(basename(dir));
      }
      config = join(realpathSync.native(dir), ...missing, '.cursor', 'mcp.json');
    }
    mkdirSync(dirname(config), { recursive: true, mode: 0o700 });
    const parent = realpathSync.native(dirname(config)), resolved = join(parent, basename(config));
    const path = client === 'cursor' ? resolved : config, lockPath = `${resolved}.lucy.lock`;
    signals.on('SIGINT', interrupt).on('SIGTERM', interrupt);
    try {
      const fd = openSync(lockPath, 'wx', 0o600);
      lock = lockPath;
      closeSync(fd);
    } catch (error) {
      if (error.code === 'EEXIST') failure = `Another install is running. If none is running, delete ${lockPath} and retry.`;
      throw error;
    }
    function prepareConfig(path, resolved) {
      const account = `${client}-${createHash('sha256').update(resolved).digest('hex').slice(0, 24)}`;
      const env = { LUCY_MEMORY_TOKEN_SOURCE: 'keychain', LUCY_MEMORY_TOKEN_ACCOUNT: account,
        LUCY_MEMORY_PERMISSIONS: 'memory:read,memory:propose', LUCY_MEMORY_BASE_URL: baseUrl,
        ...(url.protocol === 'http:' && { LUCY_MEMORY_ALLOW_INSECURE_LOOPBACK: 'true' }) };
      const entry = install && { command: process.execPath, args: [fileURLToPath(new URL('./bin.mjs', import.meta.url))], env };
      const stat = lstatSync(path, { throwIfNoEntry: false });
      if (stat && !stat.isFile()) throw new Error(failure);
      if (stat) {
        let readOnly = !(stat.mode & 0o222);
        try { closeSync(openSync(path, constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0))); }
        catch { readOnly = true; }
        if (readOnly) {
          failure = 'Client config is read-only.';
          throw new Error(failure);
        }
      }
      const raw = stat ? new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(readFileSync(path)) : toml || yaml ? '' : '{}\n';
      const bom = raw.startsWith('\uFEFF') ? '\uFEFF' : '', text = raw.slice(bom.length);
      if (toml) failure = 'Invalid or unsupported TOML. Check the client config and use [mcp_servers.lucy] for Lucy.';
      if (yaml) failure = 'Invalid or unsupported YAML. Check the client config and use mcp_servers.lucy for Lucy.';
      const updated = (toml ? editToml : yaml ? editYaml : editJson)(text, entry, account, platform);
      return { account, stat, bom, text, updated };
    }
    const { account, stat, bom, text, updated } = prepareConfig(path, resolved);
    const store = { platform, home, environment, run }, storeError = new McpLifecycleError('SECURE_STORE_ERROR').message;
    function verifyConfig() {
      failure = 'Unable to update client config. Check for changes or permission errors and retry.';
      if (realpathSync.native(dirname(path)) !== parent || lstatSync(path, { throwIfNoEntry: false })?.ctimeMs !== stat?.ctimeMs) throw new Error(failure);
    }
    failure = storeError;
    const previous = install && await secureStore('lookup', account, store);
    verifyConfig();
    // A Keychain search can hide an existing item. Never update or roll back a failed create.
    const createOnly = install && platform === 'darwin' && previous === undefined;
    if (install) failure = createOnly ? 'Cannot confirm key creation in the secure store. Rerun install.' : storeError;
    if (createOnly) await secureStore('create', account, store, token);
    try {
      if (install) {
        if (!createOnly) await secureStore('store', account, store, token);
        verifyConfig();
      }
      if (text !== updated) writeConfig(path, bom + updated, stat && (stat.mode & 0o777));
    } catch (error) {
      if (!install) throw error;
      try { await secureStore(previous === undefined ? 'clear' : 'store', account, store, previous); }
      catch { return fail(`${failure} Could not restore the previous key. Rerun install.`); }
      throw error;
    }
    if (!install) {
      failure = platform === 'darwin' ? `Cannot confirm key removal. Rerun uninstall or check lucy-memory-mcp (${account}) in Keychain Access.`
        : 'Cannot access the secure store. Rerun uninstall to remove the stored key.';
      await secureStore('clear', account, store);
      return 0;
    }
    memory = new AgentMemoryClient({ transport, token, permissions: ['memory:read'] });
  } catch (error) {
    // Parser, helper and transport errors may contain private input.
    return fail([unmanaged, mismatch, baseUrlMismatch, invalidPermissions].includes(error) ? error.message : failure);
  } finally {
    try { if (lock) unlinkSync(lock); }
    catch { return fail(`Unable to remove install lock. Delete ${lock} before retrying.`); }
    finally { signals.off('SIGINT', interrupt).off('SIGTERM', interrupt); }
    if (interrupted) return 1;
  }
  try {
    await memory.recall(JSON.stringify({ query: 'connection check', scope: { kind: 'user' }, limit: 1 }));
    stderr.write('Recall: passed.\n');
    return 0;
  } catch { return fail(`Recall: failed. Installation kept; rerun install to retry with a new key. ${baseUrlMismatch.message}`); }
}
