import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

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
  let depth = 0;
  let from = open + 1;
  let found;
  for (const { 0: token, index } of text.matchAll(tokens)) {
    if (depth === 0 && (token === ',' || token === '}')) {
      const part = text.slice(from, index);
      const key = /^\s*("(?:\\.|[^"\\])*")\s*:\s*/.exec(part);
      if (key && JSON.parse(key[1]) === name) {
        if (found) throw new Error('Duplicate config key');
        found = {
          start: from + key[0].length, end: from + part.trimEnd().length,
          removeFrom: token === '}' && from > open + 1 ? from - 1 : from,
          removeTo: token === ',' ? index + 1 : from + part.trimEnd().length,
        };
      }
      if (token === '}') break;
      from = index + 1;
    } else if (token === '{' || token === '[') depth++;
    else if (token === '}' || token === ']') depth--;
  }
  return found;
}

export function editJson(text, entry) {
  const root = JSON.parse(text);
  const open = text.search(/\S/);
  if (text[open] !== '{') throw new Error('Expected JSON object');
  const servers = member(text, open, 'mcpServers');
  if (servers && text[servers.start] !== '{') throw new Error('Expected servers object');
  const lucy = servers && member(text, servers.start, 'lucy');
  if (lucy) {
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

export function editToml(text, entry, platform) {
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
    if (!token) throw invalid;
    return token.replace(/\\(?:["\\bfnrt]|u[\da-fA-F]{4}|U[\da-fA-F]{8}|[ \t]*\r?\n)?/g, (escape) => {
      if (escape === '\\') throw invalid;
      if (escape.endsWith('\n')) return '';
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
    const name = parts.at(-1);
    const previous = scope.get(name);
    // A header can fill an implicit parent; each array element starts a fresh scope.
    if (kind === 'table' && previous && !previous.kind) {
      previous.kind = kind;
      return previous.keys;
    }
    if (previous && (kind !== 'array' || previous.kind !== 'array')) throw invalid;
    const keys = kind === 'key' ? undefined : new Map();
    scope.set(name, { kind, keys });
    return keys;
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
        if (!take(/^=/)) throw invalid;
        value();
        take(/^[ \t]+/);
      } while (take(/^,/));
      if (!take(/^\}/)) throw invalid;
    } else if (rest.startsWith('"')) {
      basic(take(rest.startsWith('"""') ? /^"""(?:[^"\\]|\\[\s\S]|"(?!""))*"{3,5}/ : /^"(?:\\[^\r\n]|[^"\\\r\n])*"/));
    } else if (rest.startsWith("'''")) {
      if (!take(/^'''[\s\S]*?'{3,5}/)) throw invalid;
    } else if (!take(/^'[^'\r\n]*'/)
        && !take(/^(?:true|false|[+-]?(?:0|[1-9](?:_?\d)*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/)) {
      throw invalid;
    }
  }
  const root = new Map();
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
    } else if (!comment) {
      const parts = key();
      declare(scope, parts, 'key');
      if ((!table.length && parts[0] === 'mcp_servers')
          || (table.length === 1 && table[0] === 'mcp_servers' && parts[0] === 'lucy')) {
        throw invalid;
      }
      if (!take(/^=/)) throw invalid;
      value();
    }
    if (take(/^[ \t]*(?:#[^\r\n]*)?(?:\r?\n|$)/) === undefined) throw invalid;
    if (!owned || comment) output += start.slice(0, start.length - rest.length);
  }
  if (!entry) return output;
  const nl = text.includes('\r\n') ? '\r\n' : '\n';
  if (output && !output.endsWith('\n')) output += nl;
  return output + [
    '[mcp_servers.lucy]', `command = ${JSON.stringify(entry.command)}`, `args = ${JSON.stringify(entry.args)}`,
    ...(platform === 'linux' ? ['env_vars = ["DBUS_SESSION_BUS_ADDRESS", "XDG_RUNTIME_DIR"]'] : []),
    '[mcp_servers.lucy.env]',
    ...Object.entries(entry.env).map(([key, value]) => `${key} = ${JSON.stringify(value)}`), '',
  ].join(nl);
}
