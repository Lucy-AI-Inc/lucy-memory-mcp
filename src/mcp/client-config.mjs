import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import formats from 'ajv-formats';

export const validAccount = (id) => typeof id === 'string' && /^(?:claude|cursor|codex)-[a-f0-9]{24}$/.test(id);
export const unmanaged = new Error('The lucy server is not managed by this installer. Rename it before retrying.');
export const mismatch = new Error('Account belongs to another profile. Remove the lucy entry manually and delete its recorded credential.');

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
  } finally {
    rmSync(temp, { force: true });
  }
}

// Locate a member in already validated JSON without reformatting siblings or rounding numbers.
function member(text, open, name) {
  const tokens = /"(?:\\.|[^"\\])*"|[{}[\],]/g;
  tokens.lastIndex = open + 1;
  let depth = 0, from = open + 1, found;
  for (const { 0: token, index } of text.matchAll(tokens)) {
    if (depth === 0 && (token === ',' || token === '}')) {
      const part = text.slice(from, index);
      const key = /^\s*("(?:\\.|[^"\\])*")\s*:\s*/.exec(part);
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
    const env = root.mcpServers.lucy?.env;
    checkOwner(env?.LUCY_MEMORY_TOKEN_SOURCE, env?.LUCY_MEMORY_TOKEN_ACCOUNT, account);
    return entry
      ? text.slice(0, lucy.start) + JSON.stringify(entry) + text.slice(lucy.end)
      : text.slice(0, lucy.removeFrom) + text.slice(lucy.removeTo);
  }
  if (!entry) return text;
  const at = (servers?.start ?? open) + 1;
  const add = servers ? `"lucy":${JSON.stringify(entry)}` : `"mcpServers":${JSON.stringify({ lucy: entry })}`;
  const comma = Object.keys(servers ? root.mcpServers : root).length ? ',' : '';
  return text.slice(0, at) + add + comma + text.slice(at);
}

export function editToml(text, entry, account, platform) {
  // Consume complete statements so table-like lines in multiline values stay opaque.
  let rest = text;
  const invalid = new Error('Invalid or unsupported TOML');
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
  function declare(scope, parts, kind) {
    for (const name of parts.slice(0, -1)) {
      if (!scope.has(name)) scope.set(name, { keys: new Map() });
      const parent = scope.get(name);
      if (!parent.keys) throw invalid;
      if (kind === 'key') {
        if (parent.kind && parent.kind !== 'dotted') throw invalid;
        parent.kind = 'dotted';
      }
      scope = parent.keys;
    }
    const name = parts.at(-1), previous = scope.get(name);
    // A header can fill an implicit parent; each array element starts a fresh scope.
    if (kind === 'table' && previous && !previous.kind) {
      previous.kind = kind;
      return previous.keys;
    }
    if (previous && (kind !== 'array' || previous.kind !== 'array')) throw invalid;
    if (kind === 'key' && !take(/^=/)) throw invalid;
    const node = kind === 'key' ? { kind, value: value() } : { kind, keys: new Map() };
    scope.set(name, node);
    return node.keys;
  }
  function value() {
    take(/^[ \t]+/);
    if (take(/^\[/)) {
      const space = /^(?:[ \t\r\n]|#[^\r\n]*)+/;
      take(space);
      while (!take(/^\]/)) {
        value();
        take(space);
        if (take(/^\]/)) break;
        if (!take(/^,/)) throw invalid;
        take(space);
      }
    } else if (take(/^\{[ \t]*/)) {
      if (take(/^\}/)) return;
      const inline = new Map();
      do {
        declare(inline, key(), 'key');
        take(/^[ \t]+/);
      } while (take(/^,/));
      if (!take(/^\}/)) throw invalid;
      return inline;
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
      const number = radix || take(/^[+-]?(?:0|[1-9](?:_?\d)*)(?:\.\d(?:_?\d)*)?(?:[eE][+-]?\d(?:_?\d)*)?/);
      if (!number) throw invalid;
      if (!radix && /[.eE]/.test(number)) return;
      const integer = BigInt(number.replaceAll('_', ''));
      if (integer !== BigInt.asIntN(64, integer)) throw invalid;
    }
  }
  const root = new Map(), registrations = new Set();
  let scope = root, table = [], owned = false, output = '';
  while (rest) {
    const start = rest;
    take(/^[ \t]+/);
    const comment = !rest || /^[#\r\n]/.test(rest);
    const header = take(/^\[{1,2}/);
    if (header) {
      table = key();
      if (!take(header === '[[' ? /^\]\]/ : /^\]/)) throw invalid;
      scope = declare(root, table, header === '[[' ? 'array' : 'table');
      if (header === '[[' && table.length === 1 && table[0] === 'mcp_servers') throw invalid;
      owned = table[0] === 'mcp_servers' && table[1] === 'lucy';
      if (owned) registrations.add(root.get('mcp_servers').keys.get('lucy').keys);
    } else if (!comment) {
      const parts = key();
      const [group, server] = [...table, ...parts];
      if (group === 'mcp_servers' && server === undefined) throw invalid;
      if (!owned && group === 'mcp_servers' && server === 'lucy') throw unmanaged;
      declare(scope, parts, 'key');
    }
    if (take(/^[ \t]*(?:#[^\r\n]*)?(?:\r?\n|$)/) === undefined) throw invalid;
    if (!owned || comment) output += start.slice(0, start.length - rest.length);
  }
  for (const server of registrations) {
    const env = server.get('env'), vars = env?.keys ?? env?.value;
    if (env?.kind === 'array' || !(vars instanceof Map)) throw unmanaged;
    checkOwner(vars.get('LUCY_MEMORY_TOKEN_SOURCE')?.value, vars.get('LUCY_MEMORY_TOKEN_ACCOUNT')?.value, account);
  }
  if (!entry) return output;
  const nl = text.includes('\r\n') ? '\r\n' : '\n';
  if (output && !output.endsWith('\n')) output += nl;
  return output + [
    '[mcp_servers.lucy]', `command = ${JSON.stringify(entry.command)}`, `args = ${JSON.stringify(entry.args)}`,
    ...(platform === 'linux' ? ['env_vars = ["DBUS_SESSION_BUS_ADDRESS", "XDG_RUNTIME_DIR"]'] : []),
    '[mcp_servers.lucy.env]',
    ...Object.entries(entry.env).map(([key, value]) => `${key} = ${JSON.stringify(value)}`), '',
  ].join(nl).replaceAll('\x7f', '\\u007F');
}
