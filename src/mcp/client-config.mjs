import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import formats from 'ajv-formats';
import YAML from 'yaml';
import { normalizeBaseUrl } from '../client/http-transport.mjs';

export const validAccount = (id) => typeof id === 'string' && /^(?:claude|cursor|codex|hermes)-[a-f0-9]{24}$/.test(id);
export const unmanaged = new Error('The lucy server is not managed by this installer. Rename it before retrying.');
export const mismatch = new Error('Account belongs to another profile. Remove the lucy entry manually and delete its recorded credential.');
export const baseUrlMismatch = new Error('To change the base URL, run uninstall for this client first.');
export const invalidPermissions = new Error('Check LUCY_MEMORY_PERMISSIONS in the client config before reinstalling.');
const conflicts = ['LUCY_MEMORY_TOKEN', 'LUCY_MEMORY_TRANSPORT_MODULE'];
const managedEnv = [...conflicts, 'LUCY_MEMORY_TOKEN_SOURCE', 'LUCY_MEMORY_TOKEN_ACCOUNT',
  'LUCY_MEMORY_BASE_URL', 'LUCY_MEMORY_PERMISSIONS', 'LUCY_MEMORY_ALLOW_INSECURE_LOOPBACK'];
const envName = (key, platform) => platform === 'win32' ? key.toUpperCase() : key;
const validEnvName = /^[A-Za-z_][A-Za-z0-9_]*$/;
const PUBLIC_PERMISSIONS = new Set(['memory:read', 'memory:propose']);

export function parsePermissions(value) {
  if (typeof value !== 'string') return;
  const permissions = value.split(',').map((item) => item.trim()).filter(Boolean);
  if (permissions.length && new Set(permissions).size === permissions.length
      && permissions.every((permission) => PUBLIC_PERMISSIONS.has(permission))) return permissions;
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

function checkEnv(env, entry, account, platform, checkDuplicate) {
  const keys = Object.keys(env).map((key) => [key, envName(key, platform)]);
  for (const [key, name] of keys) {
    if (!Object.hasOwn(env, name)) env[name] = env[key];
    if (name === 'LUCY_MEMORY_TOKEN_SOURCE' || name === 'LUCY_MEMORY_TOKEN_ACCOUNT') {
      checkDuplicate?.(key);
      if (env[name] !== env[key]) throw unmanaged;
    }
  }
  if (env.LUCY_MEMORY_TOKEN_SOURCE !== 'keychain' || !validAccount(env.LUCY_MEMORY_TOKEN_ACCOUNT)) throw unmanaged;
  if (env.LUCY_MEMORY_TOKEN_ACCOUNT !== account) throw mismatch;
  if (!entry) return;
  const vars = entry.env, requested = normalizeBaseUrl(vars.LUCY_MEMORY_BASE_URL, true), remove = [];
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
    if (conflicts.includes(name) || (key !== name && managedEnv.includes(name))) remove.push(key);
  }
  return remove;
}

export function editJson(text, entry, account, platform) {
  const root = JSON.parse(text), open = text.search(/\S/);
  if (text[open] !== '{') throw new Error('Expected JSON object');
  const servers = member(text, open, 'mcpServers');
  if (servers && text[servers.start] !== '{') throw new Error('Expected servers object');
  const lucy = servers && member(text, servers.start, 'lucy');
  if (lucy) {
    const env = root.mcpServers.lucy?.env, remove = ({ removeFrom, removeTo }) => text.slice(0, removeFrom) + text.slice(removeTo);
    if (!env) throw unmanaged;
    const envAt = member(text, lucy.start, 'env').start;
    const drop = checkEnv(env, entry, account, platform, (key) => member(text, envAt, key));
    if (!entry) return remove(lucy);
    const { env: vars, ...server } = entry;
    for (const key of drop) text = remove(member(text, envAt, key));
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

const encode = (value) => JSON.stringify(value).replace(/[\x7F-\x9F\u2028\u2029\uFFFE\uFFFF]/g,
  (ch) => `\\u${ch.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}`);

function applyEdits(text, edits) {
  for (const [start, end, raw] of edits.sort((a, b) => b[0] - a[0] || b[1] - a[1])) {
    text = text.slice(0, start) + raw + text.slice(end);
  }
  return text;
}

const invalid = new Error('Invalid or unsupported YAML');
function parseYaml(text) {
  if (/\r(?!\n)|[\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\x9F\u2028\u2029\uFFFE\uFFFF]/.test(text)) throw invalid;
  const document = YAML.parseDocument(text, { uniqueKeys: true, strict: true, maxAliasCount: 0, keepSourceTokens: true, intAsBigInt: true });
  if (document.errors.length || document.warnings.length) throw invalid;
  const root = document.contents, server = document.getIn(['mcp_servers', 'lucy'], true);
  YAML.visit(document, {
    Node(_, node) {
      if (node.anchor || YAML.isAlias(node) || node.tag) throw invalid;
    },
    Pair(_, { key }, path) {
      if (key?.type === 'PLAIN' && key.source === '<<') throw invalid;
      if (!YAML.isScalar(key) || typeof key.value !== 'string') throw path.includes(server) ? unmanaged : invalid;
    },
  });
  if (root !== null && !YAML.isMap(root)) throw invalid;
  const servers = root?.get('mcp_servers');
  if (root?.has('mcp_servers') && !YAML.isMap(servers)) throw invalid;
  if (servers?.has('lucy') && (!YAML.isMap(server) || !YAML.isMap(server.get('env')))) throw unmanaged;
  return { document, root, servers, server };
}

export function editYaml(text, entry, account, platform) {
  const { document, root, servers, server } = parseYaml(text), edits = [], nl = text.includes('\r\n') ? '\r\n' : '\n';
  const finalNewline = !text || text.endsWith('\n');
  const boundaries = new Map();
  let drop = [];

  // A compact mapping can start on the same line as its parent's ':'.
  function blockStart(offset) {
    const line = text.lastIndexOf('\n', offset - 1) + 1;
    return text.slice(line, offset).trim() ? offset : line;
  }

  // Collection ranges can include comments and indentation belonging to the next sibling.
  function blockTail(node) {
    while (YAML.isCollection(node) && !node.flow) {
      const last = node.items.at(-1);
      node = YAML.isPair(last) ? last.value ?? last.key : last;
    }
    return node;
  }

  // Other YAML readers may treat whitespace-only lines beyond the token as content.
  const blanks = (src, at) => /^(?:[ \t]*\r?\n)*(?:[ \t]+$)?/.exec(src.slice(at))[0];

  function blockEnd(node, append = false) {
    const tail = blockTail(node), at = tail.range[1];
    if (append && tail.srcToken?.type === 'block-scalar') return at + blanks(text, at).length;
    if (text[at - 1] === '\n') return at;
    const end = text.indexOf('\n', at);
    return end < 0 ? text.length : end + 1;
  }

  function block(fields, indent) {
    return Object.entries(fields).map(([key, value]) => {
      const label = Array.isArray(fields) ? '-' : `${key}:`;
      const nested = typeof value === 'object' && Object.keys(value).length;
      return indent + label + (nested ? nl + block(value, indent + '  ') : ' ' + encode(value));
    }).join(nl);
  }

  function add(node, fields, prepend = false) {
    if (!Object.keys(fields).length) return;
    if (node?.flow) {
      const append = Array.isArray(fields) && node.items.length;
      const at = append ? node.items.at(-1).range[1] : node.range[0] + 1;
      const raw = encode(fields).slice(1, -1), comma = node.items.length ? ',' : '';
      edits.push([at, at, append ? comma + raw : raw + comma]);
    } else {
      const indent = ' '.repeat(node?.srcToken.indent ?? 0);
      // Appending a line break can change the value of an unterminated block scalar.
      if (prepend || (!finalNewline && YAML.isMap(node))) {
        const at = blockStart(node.srcToken.offset), inline = at === node.srcToken.offset ? indent : '';
        edits.push([at, at, block(fields, indent).slice(inline.length) + nl + inline]);
        return;
      }
      const at = node ? blockEnd(node, true) : text.length;
      const prefix = at && text[at - 1] !== '\n' ? nl : '';
      const suffix = at === text.length && !finalNewline ? '' : nl;
      edits.push([at, at, prefix + block(fields, indent) + suffix]);
    }
  }

  function remove(node, i, kept) {
    const item = node.items[i], value = YAML.isPair(item) ? item.value : item;
    const tokens = node.srcToken.items, marker = tokens[i].start.find((t) => t.type === 'explicit-key-ind' || t.type === 'seq-item-ind');
    const start = marker?.offset ?? (item.key ?? item).range[0];
    let end = node.flow ? value.range[1] : blockEnd(value);
    const comments = [...tokens[i].start, ...(tokens[i].sep ?? []), ...(value.srcToken.props ?? value.srcToken.end ?? [])]
      .filter((t) => t.type === 'comment' && t.offset >= start && t.offset < end);
    const indent = ' '.repeat(node.srcToken.indent);
    if (node.flow) {
      // Until the first retained item, consume the following comma rather than the preceding one.
      const comma = tokens[kept ? i : i + 1]?.start.find((t) => t.type === 'comma');
      if (comma) {
        const after = comma.offset + 1;
        edits.push([comma.offset, kept && /^[ \t]*$/.test(text.slice(after, start)) ? start : after, '']);
      }
      edits.push([start, end, comments.map((t) => ` ${t.source}${nl}${indent}  `).join('')]);
    } else {
      const from = blockStart(start), inline = from === start;
      let keep = comments.map((t) => ' '.repeat(t.indent) + t.source + nl).join('');
      if (node === servers && node.items.length === 1) {
        if (inline) keep = '{}' + keep;
        else {
          const pair = root.items.find(({ key }) => key.value === 'mcp_servers');
          const at = pair.srcToken.sep.find((t) => t.type === 'map-value-ind').offset + 1;
          edits.push([at, at, ' {}']);
        }
      }
      if (inline && !keep && node === servers && node.items[i + 1]?.key.range[0] === end + indent.length) end += indent.length;
      else if (inline && text[end - 1] === '\n' && !keep.endsWith('\n')) keep += nl;
      const previous = YAML.isPair(kept) && blockTail(kept.value);
      if (previous?.srcToken?.type === 'block-scalar') boundaries.set(kept.key.value, previous);
      edits.push([from, end, keep]);
    }
  }

  function replace(node, value) {
    if (node.value === value) return;
    const [start, end] = node.range;
    // A block scalar owns its header comment and final line break.
    const suffix = node.srcToken.props?.slice(1).map((t) => t.source).join('') ?? '';
    edits.push([start, end, encode(value) + suffix]);
  }

  const env = server?.get('env');
  if (server) {
    const string = (node) => YAML.isScalar(node) && typeof node.value === 'string' && !node.value.includes('\0');
    const args = server.get('args');
    if (['x_lucy_memory_artifact', 'url', 'headers', 'http_headers', 'bearer_token_env_var'].some((key) => server.has(key))
        || (server.has('command') && !string(server.get('command', true)))
        || (server.has('args') && (!YAML.isSeq(args) || !args.items.every(string)))) throw unmanaged;
    const values = Object.create(null);
    for (const { key, value } of env.items) {
      if (!validEnvName.test(key.value) || !string(value)) throw unmanaged;
      values[key.value] = value.value;
    }
    drop = checkEnv(values, entry, account, platform);
    if (!entry) {
      const index = servers.items.findIndex(({ key }) => key.value === 'lucy');
      remove(servers, index, servers.items[index - 1]);
    } else {
      let kept;
      for (const [i, { key }] of env.items.entries()) {
        if (drop.includes(key.value)) remove(env, i, kept);
        else kept = env.items[i];
      }
      const fields = { command: entry.command };
      if (!args) fields.args = entry.args;
      else {
        for (const [i, arg] of args.items.entries()) {
          if (i < entry.args.length) replace(arg, entry.args[i]);
          else remove(args, i, entry.args.length > 0);
        }
        add(args, entry.args.slice(args.items.length));
      }
      for (const [node, vars] of [[server, fields], [env, entry.env]]) {
        const missing = {};
        for (const [key, value] of Object.entries(vars)) {
          if (node.has(key)) replace(node.get(key, true), value);
          else missing[key] = value;
        }
        add(node, missing, true);
      }
    }
  } else if (!entry) return text;
  else add(servers ?? root, servers ? { lucy: entry } : { mcp_servers: { lucy: entry } });
  let output = applyEdits(text, edits);
  if (output !== text) {
    function sameSource(node, next) {
      if (node.srcToken?.type !== next.srcToken?.type) return false;
      if (node.srcToken?.type !== 'block-scalar') return node.srcToken?.source === next.srcToken?.source;
      if (text.slice(node.range[0], node.range[1]) !== output.slice(next.range[0], next.range[1])) return false;
      const before = blanks(text, node.range[1]), after = blanks(output, next.range[1]);
      if (before === after) return true;
      const header = node.srcToken.props[0].source;
      if (header.includes('+') || !after.startsWith(before)) return false;
      // PyYAML treats spaces beyond an explicit indent as content even outside the token.
      const indicator = header.match(/\d/);
      if (!indicator) return true;
      const indent = node.srcToken.indent + Number(indicator[0]);
      return after.slice(before.length).split(/\r?\n/).every((line) => line.length <= indent);
    }

    let after = parseYaml(output);
    const fixes = [];
    for (const [key, previous] of boundaries) {
      const map = entry ? after.server.get('env') : after.servers;
      const next = blockTail(map.get(key, true));
      if (next?.srcToken?.type !== 'block-scalar' || sameSource(previous, next)) continue;
      // Keep the original blank lines, removing only those exposed by the deletion.
      const at = next.range[0] + (blockEnd(previous, true) - previous.range[0]);
      const end = at + blanks(output, at).length;
      const space = /^[ \t]+(?=#)/.exec(output.slice(end, next.range[1]))?.[0] ?? '';
      if (end > at || space) fixes.push([at, end + space.length, space ? ' '.repeat(map.srcToken.indent) : '']);
    }
    if (fixes.length) {
      output = applyEdits(output, fixes);
      after = parseYaml(output);
    }
    const expected = document.toJS() ?? {};
    const hosts = expected.mcp_servers ??= {};
    if (entry) {
      const env = { ...hosts.lucy?.env, ...entry.env };
      for (const key of drop) delete env[key];
      hosts.lucy = { ...hosts.lucy, ...entry, env };
    } else delete hosts.lucy;
    if (!isDeepStrictEqual(expected, after.document.toJS())) throw invalid;

    // Equal parsed values can hide changes to scalar spelling or chomping.
    function checkSources(node, next) {
      if (YAML.isMap(node)) {
        const pairs = new Map(next.items.map((pair) => [pair.key.value, pair]));
        for (const { key, value } of node.items) {
          if ((!entry && value === server) || (node === env && drop.includes(key.value))) continue;
          const pair = pairs.get(key.value);
          checkSources(key, pair.key);
          if ((node === server && ['command', 'args'].includes(key.value))
              || (node === env && Object.hasOwn(entry.env, key.value))) continue;
          checkSources(value, pair.value);
        }
      } else if (YAML.isSeq(node)) {
        node.items.forEach((item, i) => checkSources(item, next.items[i]));
      } else if (YAML.isScalar(node) && !sameSource(node, next)) throw invalid;
    }
    checkSources(root, after.root);
  }
  return output;
}

export function editToml(text, entry, account, platform) {
  // Consume complete statements: a multiline value can contain convincing table headers.
  const invalid = new Error('Invalid or unsupported TOML'), offset = () => text.length - rest.length;
  const root = new Map(), nl = text.match(/\r?\n/)?.[0] ?? '\n', edits = [];
  const finalNewline = !text || text.endsWith('\n');
  const space = /^(?:[ \t\r\n]|#[^\r\n]*)+/, maxDepth = 80; // Codex limits both dotted keys and nested values.
  let rest = text, scope = root, table = [], owned = false, output = '', depth = 0;
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]|\r(?!\n)/.test(text)) throw invalid;
  function validStdio(name, value) {
    if (name === 'command' || name === 'cwd') return typeof value === 'string' && !value.includes('\0');
    if (name === 'enabled' || name === 'required') return typeof value === 'boolean';
    if (name === 'startup_timeout_ms') return typeof value === 'bigint' && value >= 0n;
    if (name === 'startup_timeout_sec' || name === 'tool_timeout_sec')
      return (typeof value === 'bigint' || typeof value === 'number') && value >= 0 && value < 2 ** 64;
    return ['args', 'env_vars', 'enabled_tools', 'disabled_tools'].includes(name)
      && Array.isArray(value) && value.every((item) => typeof item.value === 'string');
  }
  function take(pattern) {
    const token = pattern.exec(rest)?.[0];
    if (token) rest = rest.slice(token.length);
    return token;
  }
  function basic(token) {
    return token.replace(/\\(?:["\\befnrt]|x[\da-fA-F]{2}|u[\da-fA-F]{4}|U[\da-fA-F]{8}|[ \t]*\r?\n[ \t\r\n]*)?/g, (escape) => {
      if (escape === '\\') throw invalid;
      if (escape.includes('\n')) return '';
      if (escape === '\\e') return '\x1b';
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
      if (!part || parts.length >= maxDepth) throw invalid;
      parts.push(part[0] === '"' ? basic(part).slice(1, -1) : part[0] === "'" ? part.slice(1, -1) : part);
      take(/^[ \t]+/);
    } while (take(/^\./));
    return parts;
  }
  function declare(scope, kind, parts) {
    for (const name of parts.slice(0, -1)) {
      if (!scope.has(name)) scope.set(name, { kind: kind === 'key' ? 'dotted' : undefined, keys: new Map() });
      const parent = scope.get(name);
      if (!parent.keys || (kind === 'key' && parent.kind !== 'dotted')) throw invalid;
      scope = parent.keys;
    }
    const name = parts.at(-1), previous = scope.get(name);
    // A header can fill an implicit parent; each array element starts a fresh scope.
    if (previous && !(kind === 'table' && !previous.kind) && !(kind === 'array' && previous.kind === 'array')) throw invalid;
    if (kind === 'key' && !take(/^=[ \t]*/)) throw invalid;
    const node = kind === 'key' ? { kind, start: offset(), value: value(), end: offset() }
      : { kind, keys: previous && kind === 'table' ? previous.keys : new Map() };
    scope.set(name, node);
    return node;
  }
  function value() {
    const open = take(/^[\[{]/);
    if (open) {
      if (++depth > maxDepth) throw invalid;
      const array = open === '[', items = array ? [] : new Map(), close = array ? /^\]/ : /^\}/;
      take(space);
      while (!take(close)) {
        const start = offset(), item = array ? { start, value: value(), end: offset() } : declare(items, 'key', key());
        if (array) items.push(item);
        else item.from = start;
        take(space);
        if (take(close)) break;
        if (!take(/^,/)) throw invalid;
        item.comma = offset() - 1;
        take(space);
      }
      depth--;
      return items;
    } else if (/^["']/.test(rest)) {
      const multi = /^(?:"""|''')/.test(rest);
      const str = rest[0] === '"' ? take(multi ? /^"""(?:[^"\\]|\\[\s\S]|"(?!""))*"{3,5}/ : /^"(?:\\[^\r\n]|[^"\\\r\n])*"/)
        : take(multi ? /^'''[\s\S]*?'{3,5}/ : /^'[^'\r\n]*'/);
      if (!str) throw invalid;
      const content = multi ? str.slice(3, -3).replace(/^\r?\n/, '') : str.slice(1, -1);
      return str[0] === '"' ? basic(content) : content;
    } else if (!take(/^[+-]?(?:inf|nan)/)) {
      const bool = take(/^(?:true|false)/);
      if (bool) return bool === 'true';
      const date = take(/^\d{4}-\d\d-\d\d/);
      if (date && !formats.get('date').validate(date)) throw invalid;
      if (date && !take(/^[Tt ](?=\d\d:)/)) return;
      if (date || /^\d\d:/.test(rest)) {
        if (!take(/^(?:[01]\d|2[0-3]):[0-5]\d(?::(?:[0-5]\d|60)(?:\.\d+)?)?/)) throw invalid;
        if (date) take(/^(?:[Zz]|[+-](?:[01]\d|2[0-3]):[0-5]\d)/);
        return;
      }
      const radix = take(/^(?:0x[\da-fA-F](?:_?[\da-fA-F])*|0o[0-7](?:_?[0-7])*|0b[01](?:_?[01])*)/);
      const digits = (radix || take(/^[+-]?(?:0|[1-9](?:_?\d)*)(?:\.\d(?:_?\d)*)?(?:[eE][+-]?\d(?:_?\d)*)?/))?.replaceAll('_', '');
      if (!Number.isFinite(Number(digits))) throw invalid;
      if (!radix && /[.eE]/.test(digits)) return Number(digits);
      const integer = BigInt(digits);
      if (integer !== BigInt.asIntN(64, integer)) throw invalid;
      return integer;
    }
  }
  while (rest) {
    const from = offset();
    take(/^[ \t]+/);
    const comment = !rest || /^[#\r\n]/.test(rest), header = take(/^\[{1,2}/);
    let node;
    if (header) {
      table = key();
      const array = header === '[[';
      if (!take(array ? /^\]\]/ : /^\]/)) throw invalid;
      owned = table[0] === 'mcp_servers' && table[1] === 'lucy';
      if (owned && table.length !== 2 && !(table.length === 3 && table[2] === 'env')) throw unmanaged;
      if (array && table[0] === 'mcp_servers' && (table.length <= 2 || owned)) throw invalid;
      node = declare(root, array ? 'array' : 'table', table);
      scope = node.keys;
    } else if (!comment) {
      const parts = key(), [group, server] = [...table, ...parts];
      if (group === 'mcp_servers' && server === undefined) throw invalid;
      node = declare(scope, 'key', parts);
      if (!owned && group === 'mcp_servers' && server === 'lucy') throw unmanaged;
      if (group === 'mcp_servers' && table.length + parts.length === 2 && !(node.value instanceof Map)) throw invalid;
      if (owned && parts.length !== 1) throw unmanaged;
      if (owned && table.length === 2) {
        if (parts[0] === 'env' && node.value instanceof Map) node.keys = node.value;
        else if (!validStdio(parts[0], node.value)) throw unmanaged;
      }
    }
    if (take(/^[ \t]*(?:#[^\r\n]*)?(?:\r?\n|$)/) === undefined) throw invalid;
    if (node && owned) {
      node.from = from;
      node.to = offset();
    } else if (!entry) output += text.slice(from, offset());
  }
  const server = root.get('mcp_servers')?.keys.get('lucy'), env = server?.keys.get('env');
  if (server) {
    if (!env) throw unmanaged;
    const values = Object.create(null);
    for (const [key, { value }] of env.keys) {
      if (!validEnvName.test(key) || typeof value !== 'string' || value.includes('\0')) throw unmanaged;
      values[key] = value;
    }
    const drop = checkEnv(values, entry, account, platform);
    if (entry) for (const key of drop) {
      const { from, end, to, comma } = env.keys.get(key);
      if (env.value instanceof Map) {
        edits.push([from, end, '']);
        if (comma) edits.push([comma, comma + 1, '']);
      } else {
        const comment = text.slice(end, to).trimStart();
        edits.push([from, to, comment && text.slice(from, end).match(/^[ \t]*/)[0] + comment]);
      }
    }
  }
  const forwarded = server?.keys.get('env_vars'), seen = new Set();
  if (forwarded) {
    const blocked = platform === 'win32' ? managedEnv : conflicts;
    for (const { start, end, value: name, comma } of forwarded.value) {
      if (!validEnvName.test(name) || blocked.includes(envName(name, platform))) throw unmanaged;
      if (entry && platform === 'linux' && seen.has(name)) {
        edits.push([start, end, '']);
        if (comma) edits.push([comma, comma + 1, '']);
      } else seen.add(name);
    }
  }
  if (!entry) return finalNewline ? output : output.replace(/\r?\n$/, '');
  // Codex clears the session variables needed by secret-tool unless explicitly forwarded.
  const session = platform === 'linux' ? ['DBUS_SESSION_BUS_ADDRESS', 'XDG_RUNTIME_DIR', 'DISPLAY'] : [];
  const { env: vars, ...fields } = entry;
  if (forwarded) {
    const missing = session.filter((name) => !seen.has(name)), at = forwarded.start + 1;
    if (missing.length) edits.push([at, at, JSON.stringify(missing).slice(1, -1) + (seen.size ? ',' : '')]);
  } else if (session.length) fields.env_vars = session;
  for (const [node, suffix, values] of [[server, '', fields], [env, '.env', vars]]) {
    const inline = node?.value instanceof Map;
    let missing = '';
    for (const [key, value] of Object.entries(values)) {
      const field = node?.keys.get(key), current = field?.value;
      if (current === value) continue;
      if (Array.isArray(value) && Array.isArray(current)) {
        const last = current.at(-1);
        for (const [i, item] of current.entries()) {
          if (i >= value.length) {
            const comma = last.comma ? item.comma : current[i - 1]?.comma;
            edits.push([item.start, item.end, '']);
            if (comma) edits.push([comma, comma + 1, '']);
          } else if (item.value !== value[i]) edits.push([item.start, item.end, encode(value[i])]);
        }
        if (value.length > current.length) {
          const at = last?.end ?? field.end - 1;
          edits.push([at, at, (last ? ',' : '') + encode(value.slice(current.length)).slice(1, -1)]);
        }
      } else if (field) edits.push([field.start, field.end, encode(value)]);
      else missing += `${key} = ${encode(value)}${inline ? ', ' : nl}`;
    }
    if (!missing) continue;
    if (inline) edits.push([node.start + 1, node.start + 1, missing]);
    else if (node?.to === undefined) text += (text && !text.endsWith('\n') ? nl : '') + `[mcp_servers.lucy${suffix}]${nl}` + missing;
    else edits.push([node.to, node.to, (node.to === text.length && !text.endsWith('\n') ? nl : '') + missing]);
  }
  text = applyEdits(text, edits);
  return finalNewline ? text : text.replace(/\r?\n$/, '');
}
