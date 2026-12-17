import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { normalizeBaseUrl } from '../client/http-transport.mjs';

export const validAccount = (id) => typeof id === 'string' && /^(?:claude|cursor)-[a-f0-9]{24}$/.test(id);
export const unmanaged = new Error('The lucy server is not managed by this installer. Rename it before retrying.');
export const mismatch = new Error('Account belongs to another profile. Remove the lucy entry manually and delete its recorded credential.');
export const baseUrlMismatch = new Error('To change the base URL, run uninstall for this client first.');
export const invalidPermissions = new Error('Check LUCY_MEMORY_PERMISSIONS in the client config before reinstalling.');
const conflicts = ['LUCY_MEMORY_TOKEN', 'LUCY_MEMORY_TRANSPORT_MODULE'];
const PUBLIC_PERMISSIONS = new Set(['memory:read', 'memory:propose']);

export function parsePermissions(value) {
  if (typeof value !== 'string') return;
  const permissions = value.split(',').map((item) => item.trim()).filter(Boolean);
  if (permissions.length && new Set(permissions).size === permissions.length
      && permissions.every((permission) => PUBLIC_PERMISSIONS.has(permission))) return permissions;
}

function checkOwner(source, recorded, account) {
  if (source !== 'keychain' || !validAccount(recorded)) throw unmanaged;
  if (recorded !== account) throw mismatch;
}

export function writeAtomic(path, text, mode = 0o600) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, text, { flag: 'wx', mode: 0o600 });
    chmodSync(temp, mode);
    renameSync(temp, path);
  } finally { rmSync(temp, { force: true }); }
}

// Locate a member in already validated JSON without reformatting siblings or rounding numbers.
function member(text, open, name) {
  const tokens = /"(?:\\.|[^"\\])*"|[{}[\],]/g;
  tokens.lastIndex = open + 1;
  let depth = 0, from = open + 1, found;
  for (const { 0: token, index } of text.matchAll(tokens)) {
    if (depth === 0 && (token === ',' || token === '}')) {
      const part = text.slice(from, index), key = /^\s*("(?:\\.|[^"\\])*")\s*:\s*/.exec(part);
      if (key && JSON.parse(key[1]) === name) {
        if (found) throw new Error('Duplicate config key');
        const end = from + part.trimEnd().length;
        found = { start: from + key[0].length, end, removeTo: token === ',' ? index + 1 : end,
          removeFrom: token === '}' && from > open + 1 ? from - 1 : from };
      }
      if (token === '}') break;
      from = index + 1;
    } else if (token === '{' || token === '[') depth++;
    else if (token === '}' || token === ']') depth--;
  }
  return found;
}

export function editJson(text, entry, account, platform) {
  const root = JSON.parse(text), open = text.search(/\S/);
  if (text[open] !== '{') throw new Error('Expected JSON object');
  const servers = member(text, open, 'mcpServers');
  if (servers && text[servers.start] !== '{') throw new Error('Expected servers object');
  const lucy = servers && member(text, servers.start, 'lucy');
  if (lucy) {
    const env = root.mcpServers.lucy?.env, remove = ({ removeFrom, removeTo }) => text.slice(0, removeFrom) + text.slice(removeTo);
    const keys = Object.keys(env ?? {}).map((key) => [key, platform === 'win32' ? key.toUpperCase() : key]);
    for (const [key, name] of keys) {
      if (!Object.hasOwn(env, name)) env[name] = env[key];
      else if (env[name] !== env[key] && (name === 'LUCY_MEMORY_TOKEN_SOURCE' || name === 'LUCY_MEMORY_TOKEN_ACCOUNT')) throw unmanaged;
    }
    checkOwner(env?.LUCY_MEMORY_TOKEN_SOURCE, env?.LUCY_MEMORY_TOKEN_ACCOUNT, account);
    if (!entry) return remove(lucy);
    const { env: vars, ...server } = entry, envAt = member(text, lucy.start, 'env').start;
    const requested = normalizeBaseUrl(vars.LUCY_MEMORY_BASE_URL, true);
    if (env.LUCY_MEMORY_BASE_URL === undefined) throw baseUrlMismatch;
    if (!parsePermissions(env.LUCY_MEMORY_PERMISSIONS)) throw invalidPermissions;
    vars.LUCY_MEMORY_PERMISSIONS = env.LUCY_MEMORY_PERMISSIONS;
    if (env.LUCY_MEMORY_ALLOW_INSECURE_LOOPBACK !== undefined) vars.LUCY_MEMORY_ALLOW_INSECURE_LOOPBACK ??= 'false';
    for (const [key, name] of keys) {
      if (name === 'LUCY_MEMORY_PERMISSIONS' && env[key] !== vars[name]) throw invalidPermissions;
      if (name === 'LUCY_MEMORY_BASE_URL') {
        let previous;
        try { previous = normalizeBaseUrl(env[key], true); } catch { throw baseUrlMismatch; }
        if (previous !== requested) throw baseUrlMismatch;
      }
      if (conflicts.includes(name) || (key !== name && Object.hasOwn(vars, name))) text = remove(member(text, envAt, key));
    }
    for (const [at, fields] of [[envAt, vars], [lucy.start, server]]) for (const [key, value] of Object.entries(fields)) {
      const field = member(text, at, key), raw = JSON.stringify(value);
      const comma = /^\s*}/.test(text.slice(at + 1)) ? '' : ',';
      text = field ? text.slice(0, field.start) + raw + text.slice(field.end)
        : text.slice(0, at + 1) + `"${key}":${raw}${comma}` + text.slice(at + 1);
    }
    return text;
  }
  if (!entry) return text;
  const at = (servers?.start ?? open) + 1, comma = Object.keys(servers ? root.mcpServers : root).length ? ',' : '';
  const add = servers ? `"lucy":${JSON.stringify(entry)}` : `"mcpServers":${JSON.stringify({ lucy: entry })}`;
  return text.slice(0, at) + add + comma + text.slice(at);
}
