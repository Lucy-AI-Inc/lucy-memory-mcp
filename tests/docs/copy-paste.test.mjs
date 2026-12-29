import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import {
  InvalidKeyError, ValidationFailureError, validateCanonicalRecallResponse,
  validateProposalRequest, validateProposalResponse, validateRecallRequest, validateRecentResponse,
} from '../../src/client/index.mjs';
import { MCP_SCHEMAS } from '../../src/mcp/schemas.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

test('client templates put the lucy command under the expected server keys with two permissions', () => {
  const files = [
    ['generic.mcp.json', 'mcpServers'],
    ['claude-desktop.json', 'mcpServers'],
    ['claude.json', 'mcpServers'],
    ['cursor.json', 'mcpServers'],
    ['vscode.json', 'servers'],
    ['openclaw.json', 'mcp', 'servers'],
  ];
  for (const [file, ...keys] of files) {
    const parsed = JSON.parse(readFileSync(resolve(root, 'src/clients', file), 'utf8'));
    let servers = parsed;
    for (const key of keys) {
      assert.deepEqual(Object.keys(servers), [key], file);
      servers = servers[key];
    }
    assert.equal(servers.lucy.command, 'lucy-memory-mcp', file);
    const blob = JSON.stringify(parsed);
    assert.match(blob, /memory:read/);
    assert.match(blob, /memory:propose/);
    assert.doesNotMatch(blob, /memory:resolve|memory:approve|memory:write/);
    assert.doesNotMatch(blob, /sk_live_|ghp_|AKIA/);
  }
});

test('Codex MCP config uses stdio and forwards the token without storing it', () => {
  const config = readFileSync(resolve(root, 'src/clients/codex.toml'), 'utf8');
  assert.match(config, /^\[mcp_servers\.lucy\]$/m);
  assert.match(config, /^command = "lucy-memory-mcp"$/m);
  assert.match(config, /^env_vars = \["LUCY_MEMORY_TOKEN"\]$/m);
  assert.match(config, /LUCY_MEMORY_PERMISSIONS\s*=\s*"memory:read,memory:propose"/);
  assert.match(config, /LUCY_MEMORY_BASE_URL\s*=\s*"https:\/\/www\.trylucy\.ai"/);
  assert.doesNotMatch(config, /<token>|sk_live_|ghp_|AKIA/);
});

test('client docs link the supported host templates without embedding credentials', () => {
  const docs = readFileSync(resolve(root, 'docs/clients.md'), 'utf8');
  assert.match(docs, /lucy-memory-mcp --help.*`-h`/);
  assert.match(docs, /lucy-memory-mcp --version.*`-v`/);
  assert.match(docs, /claude-desktop\.json/);
  assert.match(docs, /claude\.json.*`mcpServers`/);
  assert.match(docs, /codex\.toml/);
  assert.match(docs, /cursor\.json/);
  assert.match(docs, /vscode\.json/);
  assert.match(docs, /GitHub Copilot/);
  assert.match(docs, /openclaw\.json.*`mcp\.servers`/);
  assert.match(docs, /Hermes/);
  assert.match(docs, /Generic instruction-only host/);
  assert.match(docs, /MCP connected/);
  assert.match(docs, /Memory-first behavior installed/);
  assert.match(docs, /installCopilotRepositorySkill/);
  assert.match(docs, /fully quit and relaunch/i);
  assert.match(docs, /canonical-derived tool metadata/);
  assert.match(docs, /does not guess a native skills path/);
  assert.match(docs, /cannot force a client to inject, activate, prioritize, or obey/);
  assert.doesNotMatch(docs, /sk_live_|ghp_|AKIA/);
});

test('README documents the exact four tools and public imports', () => {
  const readme = readFileSync(resolve(root, 'README.md'), 'utf8');
  assert.match(readme, /memory_recall/);
  assert.match(readme, /memory_list_recent/);
  assert.match(readme, /memory_propose/);
  assert.match(readme, /memory_proposal_status/);
  assert.match(readme, /@trylucy\/agent-memory\/mcp\/stdio/);
  assert.match(readme, /@trylucy\/agent-memory\/hermes/);
  assert.match(readme, /@trylucy\/agent-memory\/onboarding/);
  assert.doesNotMatch(readme, /memory_approve|memory_forget|memory_resolve/);
});

const reference = readFileSync(resolve(root, 'docs/tool-reference.md'), 'utf8');
const ajv = new Ajv2020({ strict: true, allErrors: true });
addFormats(ajv);

function example(heading, schema) {
  const section = reference.split(`\n${heading}\n`)[1]?.split('\n#')[0];
  const block = section?.match(/```json\s*([\s\S]*?)```/);
  assert.ok(block, `Missing JSON example under ${heading}`);
  const value = JSON.parse(block[1]);
  const validate = ajv.compile(schema);
  assert.ok(validate(value), `${heading}: ${ajv.errorsText(validate.errors)}`);
  return value;
}

test('canonical recall examples request and return governed identity', () => {
  const request = example('### Arguments', MCP_SCHEMAS.recallInput);
  const response = example('### Response', MCP_SCHEMAS.canonicalRecallOutput);
  validateRecallRequest(request);
  validateCanonicalRecallResponse(response, request);
  assert.equal(request.include_identity, true);
  assert.ok(response.results[0]?.memory_id);
  assert.equal(response.notices[0].type, 'pending_conflict');
});

test('documented pending conflict is a valid proposal response requiring human resolution', () => {
  const proposal = example('### Pending response', MCP_SCHEMAS.proposalOutput);
  assert.equal(proposal.has_conflict, true);
  assert.equal(proposal.conflict.resolution_required, 'human_in_lucy');
});

test('documented approved response matches the create request', () => {
  const request = example('### Create arguments', MCP_SCHEMAS.proposalInput);
  const response = example('### Approved response', MCP_SCHEMAS.proposalOutput);
  validateProposalResponse(response, request);
  assert.equal(response.status, 'approved');
});

test('recent examples list file previews in the requested workspace', () => {
  const request = example('### Recent arguments', MCP_SCHEMAS.recentInput);
  const response = example('### Recent response', MCP_SCHEMAS.recentOutput);
  validateRecentResponse(response, request);
});

for (const [heading, operation, target, id] of [
  ['#### Forget by record ID', 'forget', 'record_id', 'record_123'],
  ['#### Revoke by memory ID', 'revoke', 'memory_id', 'mem_123'],
]) {
  test(`${operation} example accepts only one target, a valid key and removal fields`, () => {
    const request = example(heading, MCP_SCHEMAS.proposalInput);
    validateProposalRequest(request);
    assert.equal(request.operation, operation);
    const { [target]: targetId, ...untargeted } = request;
    assert.equal(targetId, id);

    const validate = ajv.compile(MCP_SCHEMAS.proposalInput);
    for (const invalid of [
      { ...request, record_id: 'record_123', memory_id: 'mem_123' },
      untargeted,
      { ...request, key: '' },
      { ...request, content: 'Use tabs.' },
      { ...request, kind: 'decision' },
      { ...request, expected_version: 1 },
    ]) {
      assert.equal(validate(invalid), false, JSON.stringify(invalid));
      assert.throws(() => validateProposalRequest(invalid), invalid.key === '' ? InvalidKeyError : ValidationFailureError);
    }
  });
}

test('relative documentation links resolve to existing paths and headings', () => {
  const files = [
    'README.md', 'docs/README.md', 'docs/reconcile.md', 'docs/tool-reference.md', 'docs/concepts.md', 'docs/architecture.md',
    'docs/quickstart.md', '.github/skills/lucy-memory-first/SKILL.md',
  ];
  for (const file of files) {
    const source = pathToFileURL(resolve(root, file));
    const markdown = readFileSync(source, 'utf8').replace(/```[\s\S]*?```/g, '');
    for (const [, href] of markdown.matchAll(/\[[^\]]*\]\(([^)\s]+)/g)) {
      const target = new URL(href, source);
      if (target.protocol !== 'file:') continue;
      assert.ok(existsSync(target), `${file}: missing target ${href}`);
      if (!target.hash) continue;
      const headings = [...readFileSync(target, 'utf8').matchAll(/^#{1,6} +(.+)$/gm)];
      const anchors = headings.map(([, title]) => title.trim().toLowerCase().replace(/[^\w -]/g, '').replaceAll(' ', '-'));
      assert.ok(anchors.includes(decodeURIComponent(target.hash.slice(1))), `${file}: missing heading ${href}`);
    }
  }
});
