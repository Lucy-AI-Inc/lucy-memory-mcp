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

const ownedTable = /^\[\s*(?:mcp_servers|"mcp_servers"|'mcp_servers')\s*\.\s*(?:lucy|"lucy"|'lucy')(?:\s*\.\s*(?:env|"env"|'env'))?\s*\]\s*(?:#.*)?$/;

export function editToml(text, entry) {
  let output = '';
  let owned = false;
  let quote = '';
  let depth = 0;
  for (const line of text.split(/(?<=\n)/)) {
    const trimmed = line.trim();
    if (!quote && !depth) {
      if (trimmed.startsWith('[')) owned = ownedTable.test(trimmed);
      if (!trimmed || trimmed.startsWith('#')) {
        output += line;
        continue;
      }
    }
    if (!owned) output += line;
    // A bracketed line inside a multiline value isn't a table boundary.
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (quote) {
        if (ch === '\\' && quote[0] === '"') i++;
        else if (line.startsWith(quote, i)) {
          i += quote.length - 1;
          if (quote.length === 3) while (line[i + 1] === ch) i++;
          quote = '';
        }
      } else if (ch === '#') break;
      else if (ch === '"' || ch === "'") {
        quote = line.startsWith(ch.repeat(3), i) ? ch.repeat(3) : ch;
        i += quote.length - 1;
      } else if (ch === '[') depth++;
      else if (ch === ']') depth--;
    }
  }
  if (quote || depth) throw new Error('Incomplete TOML value');
  if (!entry) return output;
  const nl = text.includes('\r\n') ? '\r\n' : '\n';
  if (output && !output.endsWith('\n')) output += nl;
  return output + [
    '[mcp_servers.lucy]', `command = ${JSON.stringify(entry.command)}`, `args = ${JSON.stringify(entry.args)}`,
    '[mcp_servers.lucy.env]',
    ...Object.entries(entry.env).map(([key, value]) => `${key} = ${JSON.stringify(value)}`), '',
  ].join(nl);
}
