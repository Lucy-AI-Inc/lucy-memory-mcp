import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import formats from 'ajv-formats';

export const validAccount = (id) => typeof id === 'string' && /^(?:claude|cursor|codex)-[a-f0-9]{24}$/.test(id);
export const unmanaged = new Error('The lucy server is not managed by this installer. Rename it before retrying.');
export const mismatch = new Error('Account belongs to another profile. Remove the lucy entry manually and delete its recorded credential.');
const conflicts = ['LUCY_MEMORY_TOKEN', 'LUCY_MEMORY_TRANSPORT_MODULE'];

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

export function editJson(text, entry, account) {
  const root = JSON.parse(text), open = text.search(/\S/);
  if (text[open] !== '{') throw new Error('Expected JSON object');
  const servers = member(text, open, 'mcpServers');
  if (servers && text[servers.start] !== '{') throw new Error('Expected servers object');
  const lucy = servers && member(text, servers.start, 'lucy');
  if (lucy) {
    const env = root.mcpServers.lucy?.env, remove = ({ removeFrom, removeTo }) => text.slice(0, removeFrom) + text.slice(removeTo);
    checkOwner(env?.LUCY_MEMORY_TOKEN_SOURCE, env?.LUCY_MEMORY_TOKEN_ACCOUNT, account);
    if (!entry) return remove(lucy);
    const { env: vars, ...server } = entry, envAt = member(text, lucy.start, 'env').start;
    for (const key of conflicts) if (Object.hasOwn(env, key)) text = remove(member(text, envAt, key));
    if (env.LUCY_MEMORY_ALLOW_INSECURE_LOOPBACK !== undefined) vars.LUCY_MEMORY_ALLOW_INSECURE_LOOPBACK ??= 'false';
    for (const [at, fields] of [[envAt, vars], [lucy.start, server]]) for (const [key, value] of Object.entries(fields)) {
      const field = member(text, at, key), raw = JSON.stringify(value);
      text = field ? text.slice(0, field.start) + raw + text.slice(field.end)
        : text.slice(0, at + 1) + `"${key}":${raw},` + text.slice(at + 1);
    }
    return text;
  }
  if (!entry) return text;
  const at = (servers?.start ?? open) + 1, comma = Object.keys(servers ? root.mcpServers : root).length ? ',' : '';
  const add = servers ? `"lucy":${JSON.stringify(entry)}` : `"mcpServers":${JSON.stringify({ lucy: entry })}`;
  return text.slice(0, at) + add + comma + text.slice(at);
}

export function editToml(text, entry, account, platform) {
  // Consume complete statements so table-like lines in multiline values stay opaque.
  const invalid = new Error('Invalid or unsupported TOML'), offset = () => text.length - rest.length;
  const root = new Map(), registrations = new Set(), nl = text.includes('\r\n') ? '\r\n' : '\n', edits = [];
  let rest = text, scope = root, table = [], owned = false, output = '';
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]|\r(?!\n)/.test(text)) throw invalid;
  function take(pattern) {
    const token = pattern.exec(rest)?.[0];
    if (token) rest = rest.slice(token.length);
    return token;
  }
  function basic(token) {
    return token.replace(/\\(?:["\\bfnrt]|u[\da-fA-F]{4}|U[\da-fA-F]{8}|[ \t]*\r?\n[ \t\r\n]*)?/g, (escape) => {
      if (escape === '\\') throw invalid;
      if (escape.includes('\n')) return '';
      if (escape.length === 2) return JSON.parse(`"${escape}"`);
      const point = parseInt(escape.slice(2), 16);
      if (point > 0x10ffff || (point >= 0xd800 && point <= 0xdfff)) throw invalid;
      return String.fromCodePoint(point);
    });
  }
  function key() {
    const parts = [];
    do {
      take(/^[ \t]+/);
      const part = take(/^(?:[\w-]+|'[^'\r\n]*'|"(?:\\[^\r\n]|[^"\\\r\n])*")/);
      if (!part) throw invalid;
      parts.push(part[0] === '"' ? basic(part).slice(1, -1) : part[0] === "'" ? part.slice(1, -1) : part);
      take(/^[ \t]+/);
    } while (take(/^\./));
    return parts;
  }
  function declare(scope, kind, from = offset(), parts = key()) {
    for (const name of parts.slice(0, -1)) {
      if (!scope.has(name)) scope.set(name, { keys: new Map() });
      const parent = scope.get(name);
      if (!parent.keys || (kind === 'key' && parent.kind && parent.kind !== 'dotted')) throw invalid;
      if (kind === 'key') parent.kind = 'dotted';
      scope = parent.keys;
    }
    const name = parts.at(-1), previous = scope.get(name);
    // A header can fill an implicit parent; each array element starts a fresh scope.
    if (previous && !(kind === 'table' && !previous.kind) && !(kind === 'array' && previous.kind === 'array')) throw invalid;
    if (kind === 'key' && !take(/^=[ \t]*/)) throw invalid;
    const node = kind === 'key' ? { kind, from, start: offset(), value: value(), end: offset() }
      : { kind, keys: kind === 'table' && previous ? previous.keys : new Map() };
    scope.set(name, node);
    return node.keys;
  }
  function value() {
    const open = take(/^[\[{]/);
    if (open) {
      const array = open === '[', items = array ? [] : new Map(), close = array ? /^\]/ : /^\}/;
      const space = array ? /^(?:[ \t\r\n]|#[^\r\n]*)+/ : /^[ \t]+/;
      take(space);
      while (!take(close)) {
        if (array) items.push({ start: offset(), value: value(), end: offset() });
        else declare(items, 'key');
        take(space);
        if (take(close)) break;
        if (!take(/^,/)) throw invalid;
        if (array) items.at(-1).comma = offset() - 1;
        take(space);
        if (!array && rest.startsWith('}')) throw invalid;
      }
      return items;
    } else if (/^["']/.test(rest)) {
      const multi = /^(?:"""|''')/.test(rest);
      const str = rest[0] === '"' ? take(multi ? /^"""(?:[^"\\]|\\[\s\S]|"(?!""))*"{3,5}/ : /^"(?:\\[^\r\n]|[^"\\\r\n])*"/)
        : take(multi ? /^'''[\s\S]*?'{3,5}/ : /^'[^'\r\n]*'/);
      if (!str) throw invalid;
      const content = multi ? str.slice(3, -3).replace(/^\r?\n/, '') : str.slice(1, -1);
      return str[0] === '"' ? basic(content) : content;
    } else if (!take(/^(?:true|false)/)) {
      const date = take(/^\d{4}-\d\d-\d\d(?:[Tt ]\d\d:\d\d:\d\d(?:\.\d+)?(?:[Zz]|[+-]\d\d:\d\d)?)?/);
      const time = date || take(/^\d\d:\d\d:\d\d(?:\.\d+)?/);
      if (time) {
        // Check local fields before the ISO validator adjusts for leap seconds.
        const clock = date ? date.slice(11) : time;
        if (clock && !/^(?:[01]\d|2[0-3]):[0-5]\d:(?:[0-5]\d|60)/.test(clock)) throw invalid;
        if (!formats.get(!date ? 'iso-time' : date.length === 10 ? 'date' : 'iso-date-time').validate(time)) throw invalid;
        return;
      }
      const radix = take(/^(?:0x[\da-fA-F](?:_?[\da-fA-F])*|0o[0-7](?:_?[0-7])*|0b[01](?:_?[01])*)/);
      const digits = (radix || take(/^[+-]?(?:0|[1-9](?:_?\d)*)(?:\.\d(?:_?\d)*)?(?:[eE][+-]?\d(?:_?\d)*)?/))?.replaceAll('_', '');
      if (!Number.isFinite(Number(digits))) throw invalid;
      if (!radix && /[.eE]/.test(digits)) return;
      const integer = BigInt(digits);
      if (integer !== BigInt.asIntN(64, integer)) throw invalid;
    }
  }
  while (rest) {
    const from = offset();
    take(/^[ \t]+/);
    const comment = !rest || /^[#\r\n]/.test(rest), header = take(/^\[{1,2}/);
    if (header) {
      table = key();
      if (!take(header === '[[' ? /^\]\]/ : /^\]/)) throw invalid;
      owned = table[0] === 'mcp_servers' && table[1] === 'lucy';
      if (header === '[[' && table[0] === 'mcp_servers' && (table.length === 1 || (entry && owned && table.length === 2))) throw invalid;
      scope = declare(root, header === '[[' ? 'array' : 'table', from, table);
      if (owned) registrations.add(root.get('mcp_servers').keys.get('lucy').keys);
    } else if (!comment) {
      const parts = key(), [group, server] = [...table, ...parts];
      if (group === 'mcp_servers' && server === undefined) throw invalid;
      if (!owned && group === 'mcp_servers' && server === 'lucy') throw unmanaged;
      declare(scope, 'key', from, parts);
    }
    if (take(/^[ \t]*(?:#[^\r\n]*)?(?:\r?\n|$)/) === undefined) throw invalid;
    if (header) scope.at = offset();
    if (!entry && (!owned || comment)) output += text.slice(from, offset());
  }
  function refresh(keys, fields, header, at = keys?.at, prefix = '', separator = nl) {
    let missing = '';
    for (const [key, value] of Object.entries(fields)) {
      const node = keys?.get(key), raw = JSON.stringify(value).replaceAll('\x7f', '\\u007F');
      if (!node) missing += `${prefix}${key} = ${raw}${separator}`;
      else if (node.kind !== 'key') throw invalid;
      else edits.push([node.start, node.end, raw]);
    }
    if (!missing) return;
    if (at === undefined) text += (text && !text.endsWith('\n') ? nl : '') + `[mcp_servers.lucy${header}]${nl}` + missing;
    else edits.push([at, at, (at === text.length && !text.endsWith('\n') ? nl : '') + missing]);
  }
  for (const server of registrations.size ? registrations : [null]) {
    const env = server?.get('env'), vars = env?.keys ?? env?.value;
    if (server && (env?.kind === 'array' || !(vars instanceof Map))) throw unmanaged;
    if (server) checkOwner(vars.get('LUCY_MEMORY_TOKEN_SOURCE')?.value, vars.get('LUCY_MEMORY_TOKEN_ACCOUNT')?.value, account);
    if (!entry) continue;
    const { env: values, ...fields } = entry, list = server?.get('env_vars');
    const missing = new Set(platform === 'linux' ? ['DBUS_SESSION_BUS_ADDRESS', 'XDG_RUNTIME_DIR'] : []);
    if (list) {
      if (!Array.isArray(list.value)) throw invalid;
      let separator = '';
      for (const { start, end, value, comma } of list.value) {
        const name = value instanceof Map ? value.get('name')?.value : value;
        if (typeof name !== 'string') throw invalid;
        if (conflicts.includes(name)) {
          edits.push([start, end, '']);
          if (comma) edits.push([comma, comma + 1, '']);
        } else separator = comma ? '' : ',';
        missing.delete(name);
      }
      if (missing.size) edits.push([list.end - 1, list.end - 1, separator + JSON.stringify([...missing]).slice(1, -1)]);
    } else if (missing.size) fields.env_vars = [...missing];
    for (const key of conflicts) if (vars?.has(key)) {
      const node = vars.get(key);
      if (node.kind !== 'key') throw invalid;
      edits.push([node.from, node.end]);
    }
    if (vars?.has('LUCY_MEMORY_ALLOW_INSECURE_LOOPBACK')) values.LUCY_MEMORY_ALLOW_INSECURE_LOOPBACK ??= 'false';
    refresh(server, fields, '');
    if (env?.value) refresh(vars, values, '.env', env.start + 1, '', ', ');
    else if (env?.kind === 'dotted') refresh(vars, values, '.env', server.at, 'env.');
    else refresh(vars, values, '.env');
  }
  for (const [start, end, raw] of edits.sort((a, b) => b[0] - a[0])) {
    const before = text.slice(0, start), after = text.slice(end);
    if (raw !== undefined) text = before + raw + after;
    else if (/^[ \t]*}/.test(after)) text = before.replace(/,[ \t]*$/, '') + after;
    else text = before + after.replace(/^[ \t]*(?:,[ \t]*|\r?\n|$)/, '');
  }
  return entry ? text : output;
}
