import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { Client, InMemoryTransport, LATEST_PROTOCOL_VERSION, ProtocolErrorCode } from '@modelcontextprotocol/client';
import { AgentMemoryClient } from '../../src/client/client.mjs';
import { AgentMemoryError, AuthorizationFailureError, InsufficientCreditsError, BillingUnavailableError } from '../../src/client/errors.mjs';
import { loadLucyMemoryMcpConfig } from '../../src/mcp/config.mjs';
import { createShutdownController } from '../../src/mcp/lifecycle.mjs';
import { MCP_SCHEMAS, containsExternalSchemaReference } from '../../src/mcp/schemas.mjs';
import {
  createLucyMemoryMcpServer, LUCY_MEMORY_PROMPT_NAMES, LUCY_MEMORY_PROMPTS, LUCY_MEMORY_TOOLS, safeMcpError,
} from '../../src/mcp/server.mjs';
import { main, modulePathFromUrl } from '../../src/mcp/stdio.mjs';

const USER = Object.freeze({ kind: 'user' });
const PACKAGE = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
const BIN = fileURLToPath(new URL('../../src/mcp/bin.mjs', import.meta.url));
const PACKAGE_LOCK = JSON.parse(readFileSync(new URL('../../package-lock.json', import.meta.url), 'utf8'));
const PATCHED_MCP_SDK_VERSION = '2.3.1';
const MCP_2026_07_28 = '2026-07-28';
const FROZEN_TOOL_NAMES = Object.freeze([
  'memory_recall',
  'memory_list_recent',
  'memory_propose',
  'memory_proposal_status',
]);
const recallRequest = () => ({ query: 'profile', scope: USER });
const proposeRequest = () => ({
  operation: 'create', key: 'profile.name', kind: 'fact', scope: USER, content: 'Ada',
  justification: 'User stated this.', idempotency_key: '123e4567-e89b-42d3-a456-426614174000',
});
function stdioBinTransport() {
  const mockTransport = new URL('./mock/space%20path/transport%20%23module.mjs', import.meta.url);
  return new StdioClientTransport({
    command: process.execPath,
    args: [BIN],
    cwd: fileURLToPath(new URL('../..', import.meta.url)),
    stderr: 'pipe',
    env: {
      LUCY_MEMORY_TOKEN: 'test-token',
      LUCY_MEMORY_PERMISSIONS: 'memory:read,memory:propose',
      LUCY_MEMORY_TRANSPORT_MODULE: mockTransport.href,
      LUCY_MEMORY_TIMEOUT_MS: '1000',
    },
  });
}
async function assertFrozenLucyToolSurface(client) {
  assert.deepEqual((await client.listPrompts()).prompts, LUCY_MEMORY_PROMPTS);
  const prompt = await client.getPrompt({ name: 'reconcile' });
  assert.match(prompt.messages[0].content.text, /"kind":"user"/);
  const listed = await client.listTools();
  assert.deepEqual(listed.tools.map(({ name }) => name), [...FROZEN_TOOL_NAMES]);
  assert.equal(listed.tools.some(({ name }) => /write|approve|reject|delete|restore|resolve/i.test(name)), false);
  const recalled = await client.callTool({ name: 'memory_recall', arguments: recallRequest() });
  assert.equal(recalled.isError, undefined);
  assert.equal(recalled.structuredContent.consistency, 'canonical_active');
  const recent = await client.callTool({ name: 'memory_list_recent', arguments: {} });
  assert.deepEqual(recent.structuredContent.types, ['file', 'memory']);
  const proposed = await client.callTool({ name: 'memory_propose', arguments: proposeRequest() });
  assert.equal(proposed.isError, undefined);
  assert.equal(proposed.content.length, 1);
  assert.equal(proposed.content[0].type, 'text');
  assert.equal(proposed.structuredContent.status, 'pending');
  assert.equal('saved' in proposed.structuredContent, false);
  assert.equal(JSON.parse(proposed.content[0].text).id, proposed.structuredContent.id);
  const status = await client.callTool({ name: 'memory_proposal_status', arguments: { proposal_id: 'proposal_test' } });
  assert.equal(status.isError, undefined);
  assert.equal(status.structuredContent.id, 'proposal_test');
}
const response = (body, status = 200) => ({ status, body, byteLength: Buffer.byteLength(JSON.stringify(body)) });
const recallResponse = () => ({
  schema_version: 'canonical-recall-1', request_id: 'req_test', as_of: '2026-08-20T00:00:00.000Z',
  consistency: 'canonical_active', scope: USER, results: [], notices: [],
});
const errorResponse = (code, status, retryable = false, message = code) => response({
  schema_version: '1', request_id: 'req_error', error: { code, message, retryable },
}, status);
const errorPayload = (result) => JSON.parse(result.content[0].text);
const proposalFixture = () => JSON.parse(readFileSync(new URL('../../fixtures/v1/positive/proposal-pending.json', import.meta.url), 'utf8'));

function proposalResponseFor(request) {
  const pending = proposalFixture();
  return {
    ...pending,
    id: request.proposal_id ?? 'proposal_test',
    requested: request.operation === 'create'
      ? { key: request.key, kind: request.kind, scope: request.scope }
      : pending.requested,
  };
}

async function harnessForAgentClient(t, agentClient, options = {}) {
  const server = await createLucyMemoryMcpServer({ client: agentClient, ...options });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'am03-in-memory-test', version: '1.0.0' });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  assert.equal(client.getServerVersion().version, PACKAGE.version);
  t.after(async () => { await client.close(); await server.close(); });
  return client;
}

async function inMemoryHarness(t, agentTransport, { permissions = ['memory:read', 'memory:propose'], timeoutMs = 1000 } = {}) {
  return harnessForAgentClient(t, new AgentMemoryClient({
    transport: agentTransport, token: 'test-token', permissions, timeoutMs,
  }));
}

test('canonical body and task concurrency limits reject before Agent Memory', async (t) => {
  let upstreamCalls = 0;
  const events = [];
  let unblock;
  const blocked = new Promise((resolve) => { unblock = resolve; });
  const client = await harnessForAgentClient(t, new AgentMemoryClient({
    token: 'test-token',
    permissions: ['memory:read'],
    timeoutMs: 1000,
    transport: async () => {
      upstreamCalls += 1;
      await blocked;
      return response(recallResponse());
    },
  }), {
    admission: { maxBodyBytes: 200, maxConcurrentPerTask: 1 },
    onOperabilityEvent: (event) => events.push(event),
  });

  const first = client.callTool({ name: 'memory_recall', arguments: recallRequest() });
  await new Promise((resolve) => setImmediate(resolve));
  const concurrencyRejected = await client.callTool({ name: 'memory_recall', arguments: recallRequest() });
  assert.deepEqual(errorPayload(concurrencyRejected), {
    code: 'rate_limit', message: 'Lucy rate limited the request.', retryable: false, status: 429,
  });
  const bodyRejected = await client.callTool({
    name: 'memory_recall',
    arguments: { query: 'x'.repeat(300), scope: USER },
  });
  assert.deepEqual(errorPayload(bodyRejected), {
    code: 'payload_too_large', message: 'The memory request is too large.', retryable: false, status: 413,
  });
  const bodyEvent = events.find(({ error_code }) => error_code === 'payload_too_large');
  assert.deepEqual({ ...bodyEvent, duration_ms: 0 }, {
    source: 'mcp',
    event: 'tool',
    operation: 'memory_recall',
    tool: 'memory_recall',
    outcome: 'error',
    error_code: 'payload_too_large',
    duration_ms: 0,
  });
  assert.equal('throttled' in bodyEvent, false);
  assert.equal(upstreamCalls, 1);
  unblock();
  await first;
});

test('shared authority enforces a cap across server instances and emits MCP operability events', async (t) => {
  let inFlight = 0;
  let upstreamCalls = 0;
  let unblock;
  const blocked = new Promise((resolve) => { unblock = resolve; });
  const authority = {
    async acquire(request) {
      assert.equal(request.source, 'mcp');
      if (inFlight >= 1) return { allowed: false, retryAfterMs: 250 };
      inFlight += 1;
      return { allowed: true, lease: `lease-${inFlight}` };
    },
    async release() { inFlight -= 1; },
  };
  const events = [];
  const makeAgentClient = () => new AgentMemoryClient({
    token: 'test-token',
    permissions: ['memory:read'],
    timeoutMs: 1000,
    transport: async () => {
      upstreamCalls += 1;
      await blocked;
      return response(recallResponse());
    },
  });
  const context = { subject: 'subject-1', workspace: 'workspace-1', client: 'client-1', task: 'task-1' };
  const firstClient = await harnessForAgentClient(t, makeAgentClient(), {
    admission: { authority, context },
    onOperabilityEvent: (event) => events.push(event),
  });
  const secondClient = await harnessForAgentClient(t, makeAgentClient(), {
    admission: { authority, context: { ...context, task: 'task-2' } },
    onOperabilityEvent: (event) => events.push(event),
  });

  const first = firstClient.callTool({ name: 'memory_recall', arguments: recallRequest() });
  await new Promise((resolve) => setImmediate(resolve));
  const rejected = await secondClient.callTool({ name: 'memory_recall', arguments: recallRequest() });
  assert.deepEqual(errorPayload(rejected), {
    code: 'rate_limit',
    message: 'Lucy rate limited the request.',
    retryable: false,
    status: 429,
    retry_after: 250,
  });
  assert.equal(upstreamCalls, 1);
  unblock();
  await first;
  const rateLimitEvent = events.find(({ error_code }) => error_code === 'rate_limit');
  assert.deepEqual({ ...rateLimitEvent, duration_ms: 0 }, {
    source: 'mcp',
    event: 'tool',
    operation: 'memory_recall',
    tool: 'memory_recall',
    outcome: 'error',
    error_code: 'rate_limit',
    throttled: true,
    duration_ms: 0,
  });
});

test('shared authority failures are fail-closed without upstream calls', async (t) => {
  let upstreamCalls = 0;
  const events = [];
  const client = await harnessForAgentClient(t, new AgentMemoryClient({
    token: 'test-token',
    permissions: ['memory:read'],
    timeoutMs: 1000,
    transport: async () => {
      upstreamCalls += 1;
      return response(recallResponse());
    },
  }), {
    admission: {
      context: { subject: 's', workspace: 'w', client: 'c', task: 't' },
      authority: { async acquire() { throw new Error('private'); }, async release() {} },
    },
    onOperabilityEvent: (event) => events.push(event),
  });
  const rejected = await client.callTool({ name: 'memory_recall', arguments: recallRequest() });
  assert.deepEqual(errorPayload(rejected), {
    code: 'admission_unavailable',
    message: 'Lucy admission control is temporarily unavailable.',
    retryable: false,
    status: 503,
  });
  const unavailableEvent = events.find(({ error_code }) => error_code === 'admission_unavailable');
  assert.deepEqual({ ...unavailableEvent, duration_ms: 0 }, {
    source: 'mcp',
    event: 'tool',
    operation: 'memory_recall',
    tool: 'memory_recall',
    outcome: 'error',
    error_code: 'admission_unavailable',
    duration_ms: 0,
  });
  assert.equal('throttled' in unavailableEvent, false);
  assert.equal(upstreamCalls, 0);
});

test('hostile admission decisions and operability callback failures stay contained', async (t) => {
  let upstreamCalls = 0;
  const client = await harnessForAgentClient(t, new AgentMemoryClient({
    token: 'test-token',
    permissions: ['memory:read'],
    timeoutMs: 1000,
    transport: async () => {
      upstreamCalls += 1;
      return response(recallResponse());
    },
  }), {
    admission: {
      context: { subject: 's', workspace: 'w', client: 'c', task: 't' },
      authority: {
        async acquire() {
          return Object.defineProperty({}, 'allowed', {
            get() { throw new Error('private'); },
          });
        },
        async release() {},
      },
    },
    onOperabilityEvent: async () => { throw new Error('private'); },
  });
  const rejected = await client.callTool({ name: 'memory_recall', arguments: recallRequest() });
  assert.deepEqual(errorPayload(rejected), {
    code: 'admission_unavailable',
    message: 'Lucy admission control is temporarily unavailable.',
    retryable: false,
    status: 503,
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(upstreamCalls, 0);

  const successful = await harnessForAgentClient(t, new AgentMemoryClient({
    token: 'test-token',
    permissions: ['memory:read'],
    timeoutMs: 1000,
    transport: async () => response(recallResponse()),
  }), {
    onOperabilityEvent() { throw new Error('private'); },
  });
  assert.equal((await successful.callTool({
    name: 'memory_recall', arguments: recallRequest(),
  })).isError, undefined);
});

test('core MCP server exports exactly the four frozen Lucy memory tools', async () => {
  assert.equal(PACKAGE.dependencies['@modelcontextprotocol/server'], PATCHED_MCP_SDK_VERSION);
  assert.equal(PACKAGE.dependencies['@modelcontextprotocol/client'], undefined);
  assert.equal(PACKAGE.devDependencies['@modelcontextprotocol/client'], PATCHED_MCP_SDK_VERSION);
  assert.equal('@modelcontextprotocol/sdk' in PACKAGE.dependencies, false);
  assert.equal(LATEST_PROTOCOL_VERSION, '2025-11-25');
  const api = await import('../../src/mcp/server.mjs');
  assert.deepEqual(api.LUCY_MEMORY_TOOL_NAMES, FROZEN_TOOL_NAMES);
  assert.equal(typeof api.createLucyMemoryMcpServer, 'function');
  assert.deepEqual(LUCY_MEMORY_TOOLS.map(({ name }) => name), FROZEN_TOOL_NAMES);
});

test('MCP SDK dependencies stay patched and production-separated', () => {
  assert.equal(PACKAGE.dependencies['@modelcontextprotocol/server'], PATCHED_MCP_SDK_VERSION);
  assert.equal(PACKAGE.dependencies['@modelcontextprotocol/client'], undefined);
  assert.equal(PACKAGE.devDependencies['@modelcontextprotocol/server'], undefined);
  assert.equal(PACKAGE.devDependencies['@modelcontextprotocol/client'], PATCHED_MCP_SDK_VERSION);

  const lockRoot = PACKAGE_LOCK.packages[''];
  assert.equal(lockRoot.dependencies['@modelcontextprotocol/server'], PATCHED_MCP_SDK_VERSION);
  assert.equal(lockRoot.dependencies['@modelcontextprotocol/client'], undefined);
  assert.equal(lockRoot.devDependencies['@modelcontextprotocol/server'], undefined);
  assert.equal(lockRoot.devDependencies['@modelcontextprotocol/client'], PATCHED_MCP_SDK_VERSION);

  const lockedSdkVersions = { client: new Set(), core: new Set(), server: new Set() };
  for (const [path, metadata] of Object.entries(PACKAGE_LOCK.packages)) {
    const match = path.match(/node_modules\/@modelcontextprotocol\/(client|core|server)$/);
    if (match) lockedSdkVersions[match[1]].add(metadata.version);
  }
  for (const versions of Object.values(lockedSdkVersions)) {
    assert.deepEqual([...versions], [PATCHED_MCP_SDK_VERSION]);
  }
  assert.equal(PACKAGE_LOCK.packages['node_modules/@modelcontextprotocol/server'].dev, undefined);
  assert.equal(PACKAGE_LOCK.packages['node_modules/@modelcontextprotocol/client'].dev, true);
});

test('configuration loads only the frozen permissions and bounded timeout', () => {
  const config = loadLucyMemoryMcpConfig({
    LUCY_MEMORY_TOKEN: 'token',
    LUCY_MEMORY_PERMISSIONS: 'memory:read,memory:propose',
    LUCY_MEMORY_TIMEOUT_MS: '2500',
    LUCY_MEMORY_TRANSPORT_MODULE: 'file:///tmp/transport.mjs',
  });
  assert.deepEqual(config.permissions, ['memory:read', 'memory:propose']);
  assert.equal(config.timeoutMs, 2500);
  assert.equal(config.allowInsecureLoopback, false);
  const loopbackConfig = loadLucyMemoryMcpConfig({
    LUCY_MEMORY_TOKEN: 'token',
    LUCY_MEMORY_PERMISSIONS: 'memory:read',
    LUCY_MEMORY_BASE_URL: 'http://127.0.0.1:9000',
    LUCY_MEMORY_ALLOW_INSECURE_LOOPBACK: 'true',
  });
  assert.equal(loopbackConfig.allowInsecureLoopback, true);
  assert.throws(() => loadLucyMemoryMcpConfig({
    LUCY_MEMORY_TOKEN: 'token', LUCY_MEMORY_PERMISSIONS: 'memory:write',
    LUCY_MEMORY_TRANSPORT_MODULE: 'file:///tmp/transport.mjs',
  }), (error) => error.code === 'CONFIGURATION_ERROR');
  assert.throws(() => loadLucyMemoryMcpConfig({
    LUCY_MEMORY_TOKEN: 'token', LUCY_MEMORY_PERMISSIONS: 'memory:read', LUCY_MEMORY_TIMEOUT_MS: '0',
    LUCY_MEMORY_TRANSPORT_MODULE: 'file:///tmp/transport.mjs',
  }), (error) => error.code === 'CONFIGURATION_ERROR');
  assert.throws(() => loadLucyMemoryMcpConfig({
    LUCY_MEMORY_TOKEN: 'token', LUCY_MEMORY_PERMISSIONS: 'memory:read',
    LUCY_MEMORY_BASE_URL: 'http://127.0.0.1:9000', LUCY_MEMORY_ALLOW_INSECURE_LOOPBACK: 'yes',
  }), (error) => error.code === 'CONFIGURATION_ERROR');
});

test('only standalone help and version flags print to stdout without server configuration', () => {
  const run = (...args) => spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8', env: {} });
  for (const flag of ['--help', '-h', '--version', '-v']) {
    const { status, stdout, stderr } = run(flag);
    assert.equal(status, 0, stderr);
    assert.equal(stderr, '');
    if (flag === '--version' || flag === '-v') assert.equal(stdout, `${PACKAGE.version}\n`);
    else assert.match(stdout, /^Usage: lucy-memory-mcp install .*lucy-memory-mcp uninstall .*stdio/s);
  }
  for (const args of [['--unknown'], ['--help', 'extra'], ['install', '--version']]) {
    const { status, stdout, stderr } = run(...args);
    assert.equal(status, 1);
    assert.equal(stdout, '');
    assert.match(stderr, /^Usage:/);
  }
});

test('generic MCP client completes handshake, tools/list, and all four calls through the real bin entry', async (t) => {
  const transport = stdioBinTransport();
  const client = new Client({ name: 'am03-test-client', version: '1.0.0' });
  t.after(async () => client.close());
  await client.connect(transport);
  assert.equal(client.getNegotiatedProtocolVersion(), LATEST_PROTOCOL_VERSION);
  const instructions = client.getInstructions();
  assert.equal(instructions, readFileSync(fileURLToPath(new URL('../../.github/skills/lucy-memory-first/SKILL.md', import.meta.url)), 'utf8'));

  const listed = await client.listTools();
  assert.deepEqual(listed.tools.map(({ name }) => name), FROZEN_TOOL_NAMES);
  assert.equal(listed.tools.some(({ name }) => /write|approve|reject|delete|restore|resolve/i.test(name)), false);
  const recallTool = listed.tools.find(({ name }) => name === 'memory_recall');
  const { limit, include_scores, cursor, include_query_expansion } = recallTool.inputSchema.properties;
  assert.deepEqual([limit.type, limit.minimum, limit.maximum, limit.default], ['integer', 1, 20, 3]);
  assert.deepEqual([include_scores.type, include_scores.default], ['boolean', false]);
  assert.deepEqual(recallTool.inputSchema.required, ['query', 'scope']);
  assert.deepEqual([cursor.type, cursor.minLength, cursor.maxLength, cursor.pattern], ['string', 1, 256, '^[A-Za-z0-9_-]+$']);
  assert.deepEqual([include_query_expansion.type, include_query_expansion.default], ['boolean', false]);
  assert.deepEqual(recallTool.outputSchema.properties.next_cursor, cursor);
  const expansion = recallTool.outputSchema.properties.query_expansion;
  assert.deepEqual(expansion.required, ['original_query', 'normalized_terms', 'match_mode']);
  assert.deepEqual(expansion.properties.match_mode.enum, ['unfiltered', 'literal', 'ranked']);
  assert.equal(recallTool.outputSchema.properties.results.maxItems, 20);
  const result = recallTool.outputSchema.$defs.result;
  assert.equal(result.properties.score.type, 'number');
  assert.equal(result.properties.score.minimum, 0);
  assert.match(result.properties.score.description, /include_scores/);
  assert.equal(result.required.includes('score'), false);
  const governedKinds = ['fact', 'preference', 'decision', 'rule', 'context'];
  assert.equal(recallTool.inputSchema.properties.kinds.maxItems, governedKinds.length);
  assert.deepEqual(recallTool.inputSchema.$defs.common.$defs.memoryKind.enum, governedKinds);
  const recallScopes = recallTool.inputSchema.properties.scope.oneOf;
  assert.deepEqual(recallScopes.map(({ properties }) => properties.kind.const), ['user', 'workspace', 'project']);
  assert.deepEqual(recallScopes.map(({ required }) => required), [['kind'], ['kind'], ['kind', 'id']]);
  assert.equal(recallScopes[2].properties.id.pattern, '^project_[A-Za-z0-9_-]+$');
  assert.equal(recallScopes[2].properties.id.maxLength, 128);
  assert.equal(recallTool.annotations.idempotentHint, false);
  const recentTool = listed.tools.find(({ name }) => name === 'memory_list_recent');
  assert.deepEqual(recentTool.annotations, { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
  assert.deepEqual(recentTool.inputSchema.properties.scope.oneOf, recallScopes);
  assert.deepEqual(recentTool.inputSchema.properties.scope.default, USER);
  assert.deepEqual(recentTool.inputSchema.properties.types.default, ['file', 'memory']);
  assert.equal(recentTool.inputSchema.properties.limit.default, 10);
  const proposeTool = listed.tools.find(({ name }) => name === 'memory_propose');
  assert.equal(proposeTool.inputSchema.oneOf.length, 3);
  const [createBranch, replaceBranch] = proposeTool.inputSchema.oneOf;
  assert.equal(createBranch.properties.operation.const, 'create');
  assert.equal(replaceBranch.properties.operation.const, 'replace');
  assert.deepEqual(createBranch.required.sort(), [
    'content', 'idempotency_key', 'justification', 'key', 'kind', 'operation', 'scope',
  ]);
  assert.deepEqual(replaceBranch.required.sort(), [
    'content', 'expected_version', 'idempotency_key', 'justification', 'key', 'memory_id', 'operation', 'scope',
  ]);
  assert.equal(createBranch.additionalProperties, false);
  assert.equal(replaceBranch.additionalProperties, false);
  assert.equal(createBranch.properties.content.$ref, '#/$defs/common/$defs/content');
  assert.equal(createBranch.properties.idempotency_key.$ref, '#/$defs/common/$defs/idempotencyKey');
  assert.equal(proposeTool.inputSchema.$defs.common.$defs.content.maxLength, 2000);
  assert.equal(proposeTool.inputSchema.$defs.common.$defs.justification.maxLength, 500);
  assert.equal(proposeTool.inputSchema.$defs.common.$defs.idempotencyKey.format, 'uuid');
  for (const branch of proposeTool.inputSchema.oneOf) {
    const scopes = branch.properties.scope.oneOf;
    assert.deepEqual(scopes.map(({ properties }) => properties.kind.const), ['user', 'workspace', 'project']);
    assert.deepEqual(scopes.map(({ required }) => required), [['kind'], ['kind'], ['kind', 'id']]);
    assert.equal(scopes.every(({ additionalProperties }) => additionalProperties === false), true);
  }
  assert.equal(proposeTool.annotations.idempotentHint, true);
  assert.equal(listed.tools.find(({ name }) => name === 'memory_proposal_status').annotations.idempotentHint, false);

  const recalled = await client.callTool({
    name: 'memory_recall',
    arguments: { ...recallRequest(), kinds: governedKinds },
  });
  assert.equal(recalled.isError, undefined);
  assert.equal(recalled.structuredContent.consistency, 'canonical_active');

  const recent = await client.callTool({ name: 'memory_list_recent', arguments: {} });
  assert.deepEqual(recent.structuredContent.items.map(({ type }) => type), ['file', 'memory']);

  const proposed = await client.callTool({ name: 'memory_propose', arguments: proposeRequest() });
  assert.equal(proposed.isError, undefined);
  assert.equal(proposed.structuredContent.status, 'pending');
  assert.equal('saved' in proposed.structuredContent, false);

  const status = await client.callTool({ name: 'memory_proposal_status', arguments: { proposal_id: 'proposal_test' } });
  assert.equal(status.isError, undefined);
  assert.equal(status.structuredContent.id, 'proposal_test');
  assert.equal(client.getProtocolEra(), 'legacy');
});

test('forget and revoke accept exactly one recall target in both MCP schema and client', async (t) => {
  const ajv = new Ajv2020({ strict: true });
  addFormats(ajv);
  const validate = ajv.compile(MCP_SCHEMAS.proposalInput);
  const record_id = '298c25b6e3f734c8f184c1b54c213c0c32713c5cb9110c71675c01a95f440add';
  const memory_id = 'mem_123';
  const calls = [];
  const client = await inMemoryHarness(t, async ({ payload }) => {
    const request = JSON.parse(payload);
    calls.push(request);
    return response({
      ...proposalFixture(), operation: request.operation,
      requested: { memory_id, expected_version: 3, key: request.key, kind: 'rule', scope: USER },
    });
  });
  for (const operation of ['forget', 'revoke']) {
    const base = {
      operation, key: 'rules.compute.max-local-resources', scope: USER, justification: 'User preference changed',
      idempotency_key: '55e44192-3bb3-44b9-a383-2a7788bf63ec',
    };
    for (const target of [{ record_id }, { record_id: 'rec_\u{1F600}' }, { record_id: 'a'.repeat(256) }, { memory_id, source_ref: 'conversation:preference' }]) {
      const args = { ...base, ...target, idempotency_key: randomUUID() };
      assert.equal(validate(args), true);
      const result = await client.callTool({ name: 'memory_propose', arguments: args });
      assert.equal(result.structuredContent.status, 'pending');
      assert.deepEqual(calls.at(-1), args);
    }
    for (const invalid of [{}, { record_id, memory_id }, { record_id: '' }, { record_id: '   ' }, { record_id: 'rec 1' }, { memory_id: record_id },
      { record_id: 'a'.repeat(257) }, { record_id: 'rec_1\n' }, { record_id: '\ufeff' },
      { record_id: '\u0085' }, { record_id: '\u001c' },
      { record_id, justification: '   ' }, { memory_id, justification: '\u00a0' }, { record_id, justification: '\ufeff' },
      { record_id, justification: '\u0085' }, { record_id, justification: '\u001c' },
      { record_id, idempotency_key: `urn:uuid:${base.idempotency_key}` },
      { record_id, content: 'new' }, { memory_id, expected_version: 1 }, { memory_id, kind: 'rule' }]) {
      const args = { ...base, ...invalid };
      assert.equal(validate(args), false);
      const result = await client.callTool({ name: 'memory_propose', arguments: args });
      assert.equal(errorPayload(result).code, 'validation_failure');
    }
  }
  assert.equal(calls.length, 8);
});

test('forget status accepts the next version, rejects mismatched targets and maps stale conflicts', async (t) => {
  const approved = JSON.parse(readFileSync(new URL('../../fixtures/v1/positive/proposal-approved.json', import.meta.url)));
  approved.operation = 'forget';
  const { key, scope, memory_id } = approved.requested;
  const args = { operation: 'forget', key, scope, memory_id, justification: 'Outdated', idempotency_key: proposeRequest().idempotency_key };
  let upstream = response(approved);
  const client = await inMemoryHarness(t, async () => upstream);
  const propose = (request) => client.callTool({ name: 'memory_propose', arguments: request });
  assert.deepEqual((await propose(args)).structuredContent, approved);
  const status = await client.callTool({ name: 'memory_proposal_status', arguments: { proposal_id: approved.id } });
  assert.deepEqual(status.structuredContent, approved);
  assert.equal(errorPayload(await propose({ ...args, memory_id: 'mem_other' })).code, 'malformed_response');
  upstream = errorResponse('conflict', 409);
  assert.equal(errorPayload(await propose(args)).code, 'lifecycle_conflict');
  upstream = errorResponse('version_conflict', 409);
  assert.equal(errorPayload(await propose(args)).code, 'version_conflict');
});

test('recall and both proposal tools preserve conflict data in text and structured output or fail closed', async (t) => {
  const fixture = (path) => JSON.parse(readFileSync(new URL(`../../fixtures/v1/${path}.json`, import.meta.url)));
  const pending = fixture('positive/proposal-pending-conflict');
  const recall = { ...recallResponse(), notices: fixture('positive/recall-conflict-notice').notices };
  let upstream;
  const client = await inMemoryHarness(t, async () => response(upstream));
  for (const [name, args, body] of [
    ['memory_recall', recallRequest(), recall],
    ['memory_propose', fixture('positive/create-request'), pending],
    ['memory_proposal_status', { proposal_id: pending.id }, pending],
  ]) {
    const call = () => client.callTool({ name, arguments: args });
    upstream = body;
    const result = await call();
    assert.deepEqual(result.structuredContent, body);
    assert.deepEqual(JSON.parse(result.content[0].text), body);
    const invalid = name === 'memory_recall' ? [{ ...recall, notices: [{}] }] : [
      fixture('negative/proposal-pending-partial-conflict'),
      fixture('negative/proposal-approved-conflict'),
      fixture('negative/proposal-conflict-candidate-content'),
    ];
    for (upstream of invalid) {
      const error = await call();
      assert.equal(error.isError, true);
      assert.equal(error.structuredContent, undefined);
      assert.equal(errorPayload(error).code, name === 'memory_recall' ? 'malformed_response' : 'proposal_contract_incompatible');
      assert.doesNotMatch(error.content[0].text, /Use spaces|indentation/);
    }
  }
});

test('pinned 2026-07-28 client negotiates the modern era over stdio', async (t) => {
  const transport = stdioBinTransport();
  const client = new Client(
    { name: 'am03-modern-test-client', version: '1.0.0' },
    { versionNegotiation: { mode: { pin: MCP_2026_07_28 } } },
  );
  t.after(async () => client.close());
  await client.connect(transport);
  assert.equal(client.getProtocolEra(), 'modern');
  assert.equal(client.getNegotiatedProtocolVersion(), MCP_2026_07_28);
  await assertFrozenLucyToolSurface(client);
});

test('legacy stdio client still interoperates without expanding Lucy tool authority', async (t) => {
  const transport = stdioBinTransport();
  const client = new Client({ name: 'am03-legacy-interop-client', version: '1.0.0' });
  t.after(async () => client.close());
  await client.connect(transport);
  assert.equal(client.getProtocolEra(), 'legacy');
  assert.equal(client.getNegotiatedProtocolVersion(), LATEST_PROTOCOL_VERSION);
  await assertFrozenLucyToolSurface(client);
});

test('malformed arguments and missing configured permission return protocol-safe errors', async (t) => {
  const client = await inMemoryHarness(t, async () => response(recallResponse()), { permissions: ['memory:read'] });
  const malformed = await client.callTool({ name: 'memory_recall', arguments: { scope: USER } });
  assert.equal(malformed.isError, true);
  assert.equal('structuredContent' in malformed, false);
  assert.equal(errorPayload(malformed).code, 'validation_failure');
  const missingPermission = await client.callTool({ name: 'memory_propose', arguments: proposeRequest() });
  assert.equal(missingPermission.isError, true);
  assert.equal('structuredContent' in missingPermission, false);
  assert.equal(errorPayload(missingPermission).code, 'authorization_failure');
});

test('upstream permission, transport, timeout, and malformed-response failures are normalized without raw causes', async (t) => {
  const forbidden = await inMemoryHarness(t, async () => errorResponse('forbidden', 403, false, 'token=EXAMPLE_NOT_A_SECRET internal diagnostic'));
  const forbiddenResult = await forbidden.callTool({ name: 'memory_recall', arguments: recallRequest() });
  assert.equal(forbiddenResult.isError, true);
  assert.equal('structuredContent' in forbiddenResult, false);
  assert.equal(errorPayload(forbiddenResult).code, 'authorization_failure');
  assert.equal(errorPayload(forbiddenResult).message, 'Lucy authorization failed.');
  assert.doesNotMatch(forbiddenResult.content[0].text, /EXAMPLE_NOT_A_SECRET|internal diagnostic/i);

  const failed = await inMemoryHarness(t, async () => { throw new Error('secret-token raw upstream cause'); });
  const failedResult = await failed.callTool({ name: 'memory_recall', arguments: recallRequest() });
  assert.equal(failedResult.isError, true);
  assert.equal(errorPayload(failedResult).code, 'upstream_unavailable');
  assert.equal(errorPayload(failedResult).retryable, false);
  assert.doesNotMatch(failedResult.content[0].text, /secret-token|raw upstream/i);

  let observedSignal;
  const timedOut = await inMemoryHarness(t, async ({ signal }) => {
    observedSignal = signal;
    return new Promise(() => {});
  }, { timeoutMs: 5 });
  const timeoutResult = await timedOut.callTool({ name: 'memory_recall', arguments: recallRequest() });
  assert.equal(timeoutResult.isError, true);
  assert.equal(errorPayload(timeoutResult).code, 'timeout');
  assert.equal(errorPayload(timeoutResult).retryable, false);
  assert.equal(observedSignal.aborted, true);

  const malformed = await inMemoryHarness(t, async () => ({ status: 200, body: { unexpected: true }, byteLength: 19 }));
  const malformedResult = await malformed.callTool({ name: 'memory_recall', arguments: recallRequest() });
  assert.equal(malformedResult.isError, true);
  assert.equal(errorPayload(malformedResult).code, 'malformed_response');
});

test('invalid-scope failures describe the accepted forms without exposing upstream details', async (t) => {
  const client = await inMemoryHarness(t, async () => errorResponse(
    'invalid_scope', 400, false, 'tenant=private account=private project=private',
  ));
  const result = await client.callTool({ name: 'memory_recall', arguments: recallRequest() });
  assert.equal(result.isError, true);
  assert.deepEqual(errorPayload(result), {
    code: 'invalid_scope',
    message: 'The memory scope is invalid. Use {"kind":"user"}, {"kind":"workspace"}, or {"kind":"project","id":"project_..."}.',
    retryable: false,
    status: 400,
    request_id: 'req_error',
  });
  assert.doesNotMatch(result.content[0].text, /tenant=private|account=private|project=private/);
});

test('transient MCP errors are retryable only for idempotency-key-backed proposals', async (t) => {
  const cases = [
    ['memory_recall', recallRequest(), false],
    ['memory_list_recent', {}, false],
    ['memory_propose', proposeRequest(), true],
    ['memory_proposal_status', { proposal_id: 'proposal_test' }, false],
  ];
  for (const [name, argumentsForTool, retryable] of cases) {
    const client = await inMemoryHarness(t, async () => errorResponse('service_unavailable', 503, true));
    const result = await client.callTool({ name, arguments: argumentsForTool });
    assert.equal(result.isError, true);
    assert.deepEqual(errorPayload(result), {
      code: 'upstream_unavailable',
      message: 'Lucy is temporarily unavailable.',
      retryable,
      status: 503,
      request_id: 'req_error',
    });
  }
});

test('MCP tools expose only bounded schema-valid Lucy API error request IDs', async (t) => {
  const validId = 'req_backend-error_123';
  const unsafeIds = [
    [undefined, true],
    ['not_a_request_id', true],
    [`req_${'a'.repeat(253)}`, false],
    ['req_control\nvalue', true],
    ['req_safe\n', true],
  ];

  const valid = await inMemoryHarness(t, async () => response({
    schema_version: '1', request_id: validId,
    error: { code: 'forbidden', message: 'private API message', retryable: false },
  }, 403));
  const validResult = await valid.callTool({ name: 'memory_recall', arguments: recallRequest() });
  assert.equal(validResult.isError, true);
  assert.deepEqual(errorPayload(validResult), {
    code: 'authorization_failure',
    message: 'Lucy authorization failed.',
    retryable: false,
    status: 403,
    request_id: validId,
  });
  assert.doesNotMatch(validResult.content[0].text, /private API message/);

  for (const [requestId, envelopeIsMalformed] of unsafeIds) {
    const client = await inMemoryHarness(t, async () => {
      const body = {
        schema_version: '1',
        error: { code: 'forbidden', message: 'private API message', retryable: false },
      };
      if (requestId !== undefined) body.request_id = requestId;
      return response(body, 403);
    });
    const result = await client.callTool({ name: 'memory_recall', arguments: recallRequest() });
    assert.equal(result.isError, true);
    assert.deepEqual(errorPayload(result), {
      code: envelopeIsMalformed ? 'malformed_response' : 'authorization_failure',
      message: envelopeIsMalformed ? 'Lucy returned a malformed response.' : 'Lucy authorization failed.',
      retryable: false,
      status: envelopeIsMalformed ? null : 403,
    });
    assert.equal('request_id' in errorPayload(result), false);
    assert.doesNotMatch(result.content[0].text, /private API message|not_a_request_id|control|req_safe|a{32}/);
  }
});

test('successful malformed proposal responses fail closed with a safe AM-01 compatibility error', async (t) => {
  const privateContent = 'private proposal content Authorization: Bearer EXAMPLE_NOT_A_SECRET';
  const malformedCases = [
    ['pending with decided_at', (body) => ({ ...body, decided_at: '2026-08-09T10:05:00Z' })],
    ['missing relations', ({ relations, ...body }) => body],
    ['missing expires_at', ({ expires_at, ...body }) => body],
    ['unexpected request_id', (body) => ({ ...body, request_id: 'req_internal_EXAMPLE_NOT_A_SECRET' })],
    ['unexpected internal requested payload', (body) => ({ ...body, requested: { ...body.requested, content: privateContent } })],
  ];
  for (const [tool, argumentsForTool] of [
    ['memory_propose', proposeRequest()],
    ['memory_proposal_status', { proposal_id: 'proposal_test' }],
  ]) {
    await t.test(`${tool}: valid frozen fixture passes`, async (t) => {
      const client = await inMemoryHarness(t, async ({ payload }) => response(proposalResponseFor(JSON.parse(payload)), 202));
      const result = await client.callTool({ name: tool, arguments: argumentsForTool });
      assert.equal(result.isError, undefined);
      assert.equal(result.structuredContent.status, 'pending');
    });
    for (const [name, mutate] of malformedCases) {
      await t.test(`${tool}: ${name}`, async (t) => {
        const client = await inMemoryHarness(t, async ({ payload }) => response(mutate(proposalResponseFor(JSON.parse(payload))), 202));
        const result = await client.callTool({ name: tool, arguments: argumentsForTool });
        const payload = errorPayload(result);
        assert.equal(result.isError, true);
        assert.equal('structuredContent' in result, false);
        assert.deepEqual(payload, {
          code: 'proposal_contract_incompatible',
          message: 'Lucy returned a proposal response incompatible with the frozen AM-01 contract. Ask the Lucy service operator to restore AM-01 compatibility, then retry.',
          retryable: false,
          status: null,
        });
        assert.doesNotMatch(result.content[0].text, /EXAMPLE_NOT_A_SECRET|private proposal content|Bearer|request_id|requested/i);
      });
    }
  }
});

test('oversized calls and unknown fourth tools fail before gaining authority', async (t) => {
  let transportCalls = 0;
  const client = await inMemoryHarness(t, async () => { transportCalls += 1; return response(recallResponse()); });
  const oversized = await client.callTool({ name: 'memory_propose', arguments: { ...proposeRequest(), content: 'x'.repeat(9000) } });
  assert.equal(oversized.isError, true);
  assert.equal(errorPayload(oversized).code, 'validation_failure');
  await assert.rejects(client.callTool({ name: 'memory_approve', arguments: {} }),
    (error) => error.code === ProtocolErrorCode.InvalidParams);
  assert.equal(transportCalls, 0);
});

test('memory_recall forwards the score opt-in and returns ranked and unranked scores', async (t) => {
  const request = { ...recallRequest(), limit: 20, include_scores: true };
  const body = recallResponse();
  body.results = [0.8754, 0].map((score, index) => ({
    record_id: `record_${index}`, key: null, kind: 'fact', scope: USER, content: 'Ada', score,
    status: 'active', persisted: true, approval_status: 'approved', version: null,
    provenance: { type: 'lucy_canonical', record_id: `record_${index}`, proposal_id: null, canonical_payload_hash: null, written_at: body.as_of },
  }));
  let payload;
  const client = await inMemoryHarness(t, async (call) => {
    payload = JSON.parse(call.payload);
    return response(body);
  });
  const result = await client.callTool({ name: 'memory_recall', arguments: request });
  assert.deepEqual(payload, request);
  assert.deepEqual(result.structuredContent, body);
  assert.deepEqual(JSON.parse(result.content[0].text), body);
  const unexpected = await client.callTool({ name: 'memory_recall', arguments: recallRequest() });
  assert.equal(errorPayload(unexpected).code, 'malformed_response');
});

test('memory_recall passes the next cursor and preserves query expansion across pages', async (t) => {
  const request = { ...recallRequest(), keys: ['profile.name'], kinds: ['fact'], include_query_expansion: true };
  const query_expansion = { original_query: request.query, normalized_terms: ['profile'], match_mode: 'ranked' };
  const first = { ...recallResponse(), query_expansion, next_cursor: 'page-2_A' };
  const last = { ...recallResponse(), query_expansion };
  const calls = [];
  const client = await inMemoryHarness(t, async ({ payload }) => {
    calls.push(JSON.parse(payload));
    return response(calls.length === 1 ? first : last);
  });
  const call = (args) => client.callTool({ name: 'memory_recall', arguments: args });
  for (const invalid of [{ cursor: 'a/b' }, { include_query_expansion: 'true' }]) {
    assert.equal(errorPayload(await call({ ...request, ...invalid })).code, 'validation_failure');
  }
  const page = await call(request);
  assert.deepEqual(page.structuredContent, first);
  assert.deepEqual(JSON.parse(page.content[0].text), first);
  const next = { ...request, cursor: page.structuredContent.next_cursor };
  assert.deepEqual((await call(next)).structuredContent, last);
  assert.deepEqual(calls, [request, next]);
  assert.equal(errorPayload(await call(recallRequest())).code, 'malformed_response');
});

test('memory_list_recent validates filters, permissions and returned scope', async (t) => {
  const scope = { kind: 'project', id: 'project_abc' };
  const body = { schema_version: '1', request_id: 'req_recent', as_of: '2026-08-24T12:00:00Z', scope, types: ['memory'], items: [] };
  const calls = [];
  const transport = async ({ operation, payload }) => {
    calls.push([operation, JSON.parse(payload)]);
    return response(body);
  };
  const name = 'memory_list_recent';
  const denied = await inMemoryHarness(t, transport, { permissions: ['memory:propose'] });
  assert.equal(errorPayload(await denied.callTool({ name, arguments: {} })).code, 'authorization_failure');
  const client = await inMemoryHarness(t, transport, { permissions: ['memory:read'] });
  for (const args of [{ cursor: 'x' }, { limit: 21 }, { types: ['memory', 'memory'] }]) {
    assert.equal(errorPayload(await client.callTool({ name, arguments: args })).code, 'validation_failure');
  }
  const args = { scope, types: ['memory'], limit: 5 };
  const result = await client.callTool({ name, arguments: args });
  assert.deepEqual(calls, [['recent', args]]);
  assert.deepEqual(result.structuredContent, body);
  assert.deepEqual(JSON.parse(result.content[0].text), body);
  assert.equal(errorPayload(await client.callTool({ name, arguments: { ...args, scope: USER } })).code, 'malformed_response');
});

test('Lucy tool descriptions explain when to use each tool and how to interpret its outcome', () => {
  const [recall, recent, propose, status] = LUCY_MEMORY_TOOLS.map((tool) => tool.description);
  assert.match(recall, /active approved.*standing rules/i);
  assert.match(recall, /do not use.*one-shot drafting.*memory_proposal_status/i);
  assert.match(recall, /read-only.*query.*scope.*include_identity.*forget or revoke.*include_scores/i);
  assert.match(recall, /include_query_expansion: true.*next_cursor as cursor.*unchanged/i);
  assert.match(recall, /empty results.*does not disclose/i);
  assert.match(recall, /inspect notices.*surface.*user.*pending conflicts/i);
  for (const description of [propose, status]) {
    assert.match(description, /has_conflict.*alert the user.*resolve.*Lucy.*never self-approve.*overwrite.*forget/i);
  }
  assert.match(recent, /recently updated files and memories.*scope.*without a query.*read-only/i);

  assert.match(propose, /create.*replace.*forget.*revoke.*auto memory.*approval/i);
  assert.match(propose, /do not use.*memory_recall.*memory_proposal_status/i);
  assert.match(propose, /fresh UUID idempotency_key.*identical retry/i);
  assert.match(propose, /status and id.*pending.*memory_proposal_status/i);

  assert.match(status, /approval status.*memory_propose.*pending.*id as proposal_id/i);
  assert.match(status, /do not use.*memory_recall.*resubmit.*memory_propose/i);
  assert.match(status, /read-only.*bound.*polling.*backoff.*read request.*stop.*no longer pending/i);
  assert.match(status, /only when status is approved.*result.*memory_id.*memory_version.*receipt_id/i);
  assert.match(status, /never infer approval, persistence, or removal from pending, rejected, expired, or superseded/i);
});

test('Lucy tool schemas describe each request, response, and nested field', () => {
  const { recallInput, proposalInput, canonicalRecallOutput, proposalOutput } = MCP_SCHEMAS;
  const { requested, result } = proposalOutput.properties;
  for (const schema of [
    ...LUCY_MEMORY_TOOLS.flatMap(({ inputSchema, outputSchema }) => [inputSchema, outputSchema]),
    ...proposalInput.oneOf,
    ...Object.values(recallInput.$defs.common.$defs),
    ...recallInput.properties.scope.oneOf,
    ...Object.values(canonicalRecallOutput.$defs),
    ...canonicalRecallOutput.$defs.scope.oneOf,
    canonicalRecallOutput.properties.query_expansion,
    canonicalRecallOutput.properties.notices.items,
    proposalOutput.properties.conflict,
    proposalOutput.properties.conflict.properties.candidates.items,
    ...requested.oneOf,
    result.oneOf.find(({ type }) => type === 'object'),
  ]) {
    assert.match(schema.description, /\S/, schema.title);
    for (const [name, field] of Object.entries(schema.properties ?? {})) {
      assert.match(field.description, /\S/, name);
    }
  }
  assert.match(recallInput.properties.scope.description, /search/i);
  assert.deepEqual(recallInput.properties.scope.examples[0], USER);
});

test('MCP recall schema accepts include_identity only as an optional boolean', () => {
  const ajv = new Ajv2020({ strict: true });
  addFormats(ajv);
  const validate = ajv.compile(LUCY_MEMORY_TOOLS[0].inputSchema);
  assert.equal(validate(recallRequest()), true);
  assert.equal(validate({ ...recallRequest(), include_identity: true }), true);
  assert.equal(validate({ ...recallRequest(), include_identity: false }), true);
  for (const include_identity of ['true', 1, null, [], {}]) {
    assert.equal(validate({ ...recallRequest(), include_identity }), false);
  }
});

test('tools/list fits within the 64 KiB stdio line limit', () => {
  assert.ok(Buffer.byteLength(JSON.stringify({ tools: LUCY_MEMORY_TOOLS }), 'utf8') < 65_536);
});

test('MCP schemas preserve frozen inputs and advertise the strict canonical recall output', () => {
  assert.equal(LUCY_MEMORY_TOOLS[0].inputSchema, MCP_SCHEMAS.recallInput);
  assert.equal(LUCY_MEMORY_TOOLS[0].outputSchema, MCP_SCHEMAS.canonicalRecallOutput);
  assert.equal(LUCY_MEMORY_TOOLS[1].inputSchema, MCP_SCHEMAS.recentInput);
  assert.equal(LUCY_MEMORY_TOOLS[1].outputSchema, MCP_SCHEMAS.recentOutput);
  assert.equal(LUCY_MEMORY_TOOLS[2].inputSchema, MCP_SCHEMAS.proposalInput);
  assert.equal(LUCY_MEMORY_TOOLS[2].outputSchema, MCP_SCHEMAS.proposalOutput);
  assert.equal(LUCY_MEMORY_TOOLS[3].inputSchema, MCP_SCHEMAS.proposalStatusInput);
  assert.equal(LUCY_MEMORY_TOOLS[3].outputSchema, MCP_SCHEMAS.proposalOutput);
  for (const schema of Object.values(MCP_SCHEMAS)) assert.equal(containsExternalSchemaReference(schema), false);
  const ajv = new Ajv2020({ strict: true, allErrors: true });
  addFormats(ajv);
  for (const [name, schema] of Object.entries(MCP_SCHEMAS)) assert.doesNotThrow(() => ajv.compile(schema), name);
  const validateStatus = ajv.compile(MCP_SCHEMAS.proposalStatusInput);
  assert.equal(validateStatus({ proposal_id: 'proposal_456' }), true);
  assert.equal(validateStatus({ proposal_id: 'proposal_456', scope: USER }), false);
  assert.equal(validateStatus({ proposal_id: 'mem_123' }), false);
  assert.equal(validateStatus({}), false);
  const recallFixture = recallResponse();
  const proposalFixture = JSON.parse(readFileSync(new URL('../../fixtures/v1/positive/proposal-pending.json', import.meta.url), 'utf8'));
  assert.equal(ajv.compile(MCP_SCHEMAS.canonicalRecallOutput)(recallFixture), true);
  assert.equal(ajv.compile(MCP_SCHEMAS.proposalOutput)(proposalFixture), true);
});

test('unknown AgentMemoryError codes collapse to a fixed internal MCP code', () => {
  const maliciousCode = ['token', 'lucy', 'sk', 'secret'].join('_');
  const malicious = new AgentMemoryError('Authorization: Bearer EXAMPLE_NOT_A_SECRET', {
    code: maliciousCode, status: 500, retryable: true,
  });
  assert.deepEqual(safeMcpError(malicious), {
    code: 'internal_mcp_error',
    message: 'Lucy Memory MCP could not complete the request.',
    retryable: false,
    status: null,
  });
  const safeCodes = [
    'authentication_failure', 'authorization_failure', 'invalid_scope', 'invalid_key', 'invalid_kind',
    'validation_failure', 'proposal_not_found', 'memory_not_found', 'version_conflict', 'lifecycle_conflict',
    'rate_limit', 'upstream_unavailable', 'timeout', 'malformed_response', 'internal_lucy_error',
    'insufficient_credits', 'billing_unavailable',
  ];
  for (const code of safeCodes) {
    const result = safeMcpError(new AgentMemoryError('token=EXAMPLE_NOT_A_SECRET /example/private', { code, status: 400 }));
    assert.equal(result.code, code);
    assert.doesNotMatch(JSON.stringify(result), /EXAMPLE_NOT_A_SECRET|\/example\/private/);
  }
});

test('billing errors stay distinct on the MCP surface', () => {
  const credits = safeMcpError(new InsufficientCreditsError('token=EXAMPLE_NOT_A_SECRET', { status: 402 }));
  assert.deepEqual(credits, {
    code: 'insufficient_credits',
    message: 'The workspace does not have enough Lucy credits for this Agent Memory operation.',
    retryable: false,
    status: 402,
  });
  const billingError = new BillingUnavailableError('token=EXAMPLE_NOT_A_SECRET', { status: 503 });
  const billing = safeMcpError(billingError, 'memory_propose');
  assert.equal(billing.code, 'billing_unavailable');
  assert.equal(billing.retryable, true);
  assert.equal(billing.status, 503);
  assert.equal(safeMcpError(billingError, 'memory_recall').retryable, false);
  assert.equal(safeMcpError(billingError, 'memory_proposal_status').retryable, false);
  assert.equal(safeMcpError(billingError).retryable, false);
  assert.doesNotMatch(JSON.stringify(credits), /EXAMPLE_NOT_A_SECRET/);
});

test('server rejects structural client substitutes outside the AgentMemoryClient authority boundary', async () => {
  const structuralSubstitute = {
    recall: async () => recallResponse(),
    propose: async () => ({}),
    proposalStatus: async () => ({}),
  };
  await assert.rejects(
    createLucyMemoryMcpServer({ client: structuralSubstitute }),
    /client must be an exact non-proxy AgentMemoryClient/,
  );
});

test('server rejects frozen exact-prototype structural substitutes at the nominal boundary', async () => {
  const forgedClient = Object.freeze(Object.create(AgentMemoryClient.prototype));
  await assert.rejects(
    Promise.resolve().then(() => createLucyMemoryMcpServer({ client: forgedClient })),
    /client must be an exact non-proxy AgentMemoryClient/,
  );
});

test('nominal admission ignores mutable AgentMemoryError Symbol.hasInstance hooks', async () => {
  const forgedClient = Object.freeze(Object.create(AgentMemoryClient.prototype));
  const original = Object.getOwnPropertyDescriptor(AgentMemoryError, Symbol.hasInstance);
  Object.defineProperty(AgentMemoryError, Symbol.hasInstance, {
    configurable: true,
    value: () => true,
  });
  try {
    await assert.rejects(
      createLucyMemoryMcpServer({ client: forgedClient }),
      /client must be an exact non-proxy AgentMemoryClient/,
    );
  } finally {
    if (original) Object.defineProperty(AgentMemoryError, Symbol.hasInstance, original);
    else delete AgentMemoryError[Symbol.hasInstance];
  }
});

test('nominal admission uses captured reflection instead of mutable Object.getPrototypeOf', async () => {
  const forgedClient = Object.freeze(Object.create(AgentMemoryClient.prototype));
  const original = Object.getPrototypeOf;
  Object.getPrototypeOf = (value) => (
    value === forgedClient ? AgentMemoryClient.prototype : AuthorizationFailureError.prototype
  );
  try {
    await assert.rejects(
      createLucyMemoryMcpServer({ client: forgedClient }),
      /client must be an exact non-proxy AgentMemoryClient/,
    );
  } finally {
    Object.getPrototypeOf = original;
  }
});

test('nominal admission ignores mutable AgentMemoryClient Symbol.hasInstance hooks', async () => {
  const forgedClient = Object.freeze(Object.create(AgentMemoryClient.prototype));
  const original = Object.getOwnPropertyDescriptor(AgentMemoryClient, Symbol.hasInstance);
  Object.defineProperty(AgentMemoryClient, Symbol.hasInstance, {
    configurable: true,
    value: () => { throw new AuthorizationFailureError(); },
  });
  try {
    await assert.rejects(
      createLucyMemoryMcpServer({ client: forgedClient }),
      /client must be an exact non-proxy AgentMemoryClient/,
    );
  } finally {
    if (original) Object.defineProperty(AgentMemoryClient, Symbol.hasInstance, original);
    else delete AgentMemoryClient[Symbol.hasInstance];
  }
});

test('nominal admission uses captured Reflect.apply for its private-brand probe', async () => {
  const forgedClient = Object.freeze(Object.create(AgentMemoryClient.prototype));
  const original = Reflect.apply;
  Reflect.apply = (target, thisArgument, argumentsList) => (
    target === AgentMemoryClient.prototype.recall && thisArgument === forgedClient
      ? Promise.reject(new AuthorizationFailureError())
      : original(target, thisArgument, argumentsList)
  );
  try {
    await assert.rejects(
      createLucyMemoryMcpServer({ client: forgedClient }),
      /client must be an exact non-proxy AgentMemoryClient/,
    );
  } finally {
    Reflect.apply = original;
  }
});

test('server rejects subclasses and proxies outside the exact AgentMemoryClient authority boundary', async () => {
  const transport = async () => response(recallResponse());
  const options = {
    transport, token: 'test-token', permissions: ['memory:read', 'memory:propose'], timeoutMs: 1000,
  };
  class OverridingClient extends AgentMemoryClient {}
  const subclass = new OverridingClient(options);
  const genuineClient = new AgentMemoryClient(options);
  const transparentProxy = new Proxy(genuineClient, {});
  const prototypeSpoofingProxy = new Proxy({}, {
    getPrototypeOf: () => AgentMemoryClient.prototype,
  });

  for (const client of [subclass, transparentProxy, prototypeSpoofingProxy]) {
    await assert.rejects(
      Promise.resolve().then(() => createLucyMemoryMcpServer({ client })),
      /client must be an exact non-proxy AgentMemoryClient/,
    );
  }
});

test('server dispatches only captured canonical AgentMemoryClient operations', async (t) => {
  const proposalResponse = {
    schema_version: '1', id: 'proposal_test', status: 'pending', operation: 'create', proposal_version: 1,
    requested: { key: 'profile.name', kind: 'fact', scope: USER }, result: null, relations: [],
    created_at: '2026-08-20T00:00:00.000Z', decided_at: null, expires_at: '2026-08-27T00:00:00.000Z',
  };
  const authoritativeCalls = [];
  const transport = async ({ operation }) => {
    authoritativeCalls.push(operation);
    return response(operation === 'recall' ? recallResponse() : proposalResponse);
  };
  const client = new AgentMemoryClient({
    transport, token: 'test-token', permissions: ['memory:read', 'memory:propose'], timeoutMs: 1000,
  });
  const harness = await harnessForAgentClient(t, client);
  const originalRecallCanonical = AgentMemoryClient.prototype.recallCanonical;
  let overrideCalls = 0;
  AgentMemoryClient.prototype.recallCanonical = async () => {
    overrideCalls += 1;
    return recallResponse();
  };
  try {
    await harness.callTool({ name: 'memory_recall', arguments: recallRequest() });
    await harness.callTool({ name: 'memory_list_recent', arguments: {} });
    await harness.callTool({ name: 'memory_propose', arguments: proposeRequest() });
    await harness.callTool({ name: 'memory_proposal_status', arguments: { proposal_id: 'proposal_test' } });
  } finally {
    AgentMemoryClient.prototype.recallCanonical = originalRecallCanonical;
  }
  assert.equal(overrideCalls, 0);
  assert.deepEqual(authoritativeCalls, ['canonical-recall', 'recent', 'propose', 'proposal-status']);
});

test('tool annotations are deeply immutable across server instances', async (t) => {
  for (const tool of LUCY_MEMORY_TOOLS) assert.equal(Object.isFrozen(tool.annotations), true);
  assert.throws(() => { LUCY_MEMORY_TOOLS[0].annotations.readOnlyHint = false; }, TypeError);
  const client = await inMemoryHarness(t, async () => response(recallResponse()));
  const listed = await client.listTools();
  const recall = listed.tools.find(({ name }) => name === 'memory_recall');
  const propose = listed.tools.find(({ name }) => name === 'memory_propose');
  const status = listed.tools.find(({ name }) => name === 'memory_proposal_status');
  assert.equal(recall.annotations.readOnlyHint, true);
  assert.equal(recall.annotations.idempotentHint, false);
  assert.equal(propose.annotations.destructiveHint, true);
  assert.equal(propose.annotations.idempotentHint, true);
  assert.equal(status.annotations.readOnlyHint, true);
  assert.equal(status.annotations.idempotentHint, false);
});

test('safe MCP errors permit retries only for idempotent proposals and validate status without exposing hostile metadata', () => {
  const hostile = new AgentMemoryError('token=EXAMPLE_NOT_A_SECRET', {
    code: 'timeout',
    status: 'https://example@invalid.example',
    retryable: 'Authorization: Bearer EXAMPL...CRET',
  });
  assert.deepEqual(safeMcpError(hostile, 'memory_propose'), {
    code: 'timeout',
    message: 'The Lucy request timed out.',
    retryable: true,
    status: null,
  });
  const bounded = new AgentMemoryError('hidden', { code: 'rate_limit', status: 429, retryable: false });
  assert.deepEqual(safeMcpError(bounded, 'memory_recall'), {
    code: 'rate_limit',
    message: 'Lucy rate limited the request.',
    retryable: false,
    status: 429,
  });
  let detailReads = 0;
  const arbitraryDetails = new Proxy({ request_id: 'req_untrusted_details' }, {
    get() { detailReads += 1; throw new Error('untrusted detail getter'); },
  });
  assert.deepEqual(safeMcpError(new AgentMemoryError('hidden', {
    code: 'timeout', status: 504, details: arbitraryDetails,
  }), 'memory_proposal_status'), {
    code: 'timeout',
    message: 'The Lucy request timed out.',
    retryable: false,
    status: 504,
  });
  assert.equal(detailReads, 0);
  Object.defineProperty(hostile, 'status', { configurable: true, get() { throw new Error('secret getter'); } });
  assert.doesNotThrow(() => safeMcpError(hostile, 'memory_propose'));
  assert.equal(safeMcpError(hostile, 'memory_propose').status, null);
});

test('startup failures emit only deterministic diagnostics and never contaminate stdout', async () => {
  const throwingTransport = new URL('./mock/throwing-transport.mjs', import.meta.url).href;
  const stdout = new PassThrough();
  const stdoutChunks = [];
  stdout.on('data', (chunk) => stdoutChunks.push(chunk));
  const diagnostics = [];
  const exits = [];
  const result = await main({
    environment: {
      LUCY_MEMORY_TOKEN: 'EXAMPLE_NOT_A_SECRET',
      LUCY_MEMORY_PERMISSIONS: 'memory:read,memory:propose',
      LUCY_MEMORY_TRANSPORT_MODULE: throwingTransport,
    },
    stdin: new PassThrough(), stdout,
    stderr: { write: (value) => { diagnostics.push(String(value)); return true; } },
    exit: (code) => exits.push(code),
  });
  assert.equal(result, null);
  assert.deepEqual(exits, [1]);
  assert.equal(Buffer.concat(stdoutChunks).length, 0);
  assert.equal(diagnostics.join(''), 'TRANSPORT_LOAD_ERROR: Lucy Memory MCP transport could not be loaded.\n');
  assert.doesNotMatch(diagnostics.join(''), /bearer|api[_-]?key|authorization|invalid\.example|\/example\/private/i);

  const admissionDiagnostics = [];
  const admissionExits = [];
  await main({
    environment: {
      LUCY_MEMORY_TOKEN: 'EXAMPLE_NOT_A_SECRET',
      LUCY_MEMORY_PERMISSIONS: 'memory:read,memory:propose',
      LUCY_MEMORY_TRANSPORT_MODULE: new URL('./mock/space%20path/transport%20%23module.mjs', import.meta.url).href,
      LUCY_MEMORY_ADMISSION_MODULE: new URL('./mock/missing-admission.mjs', import.meta.url).href,
    },
    stdin: new PassThrough(), stdout: new PassThrough(),
    stderr: { write: (value) => { admissionDiagnostics.push(String(value)); return true; } },
    exit: (code) => admissionExits.push(code),
  });
  assert.deepEqual(admissionExits, [1]);
  assert.equal(admissionDiagnostics.join(''), 'ADMISSION_LOAD_ERROR: Lucy Memory MCP admission control could not be loaded.\n');

  const configDiagnostics = [];
  const configExits = [];
  await main({
    environment: {
      LUCY_MEMORY_TOKEN: 'Authorization: Bearer EXAMPLE_NOT_A_SECRET',
      LUCY_MEMORY_PERMISSIONS: 'memory:write',
      LUCY_MEMORY_TRANSPORT_MODULE: throwingTransport,
    },
    stdin: new PassThrough(), stdout: new PassThrough(),
    stderr: { write: (value) => { configDiagnostics.push(String(value)); return true; } },
    exit: (code) => configExits.push(code),
  });
  assert.deepEqual(configExits, [1]);
  assert.equal(configDiagnostics.join(''), 'CONFIGURATION_ERROR: Lucy Memory MCP configuration is invalid.\n');
  assert.doesNotMatch(configDiagnostics.join(''), /bearer|fake-secret|memory:write/i);

  const startupDiagnostics = [];
  const startupExits = [];
  await main({
    runtimeFactory: async () => { throw new Error('Authorization: Bearer EXAMPLE_NOT_A_SECRET https://example@invalid.example /example/private'); },
    stderr: { write: (value) => { startupDiagnostics.push(String(value)); return true; } },
    exit: (code) => startupExits.push(code),
  });
  assert.deepEqual(startupExits, [1]);
  assert.equal(startupDiagnostics.join(''), 'STARTUP_ERROR: Lucy Memory MCP could not start.\n');
  assert.doesNotMatch(startupDiagnostics.join(''), /bearer|invalid\.example|\/example\/private/i);
});

test('shutdown is idempotent, exits zero on success, and safely fails nonzero', async () => {
  let closes = 0;
  const successCodes = [];
  const success = createShutdownController({
    close: async () => { closes += 1; },
    writeDiagnostic: () => assert.fail('unexpected diagnostic'),
    setExitCode: (code) => successCodes.push(code),
  });
  assert.deepEqual(await Promise.all([success(), success()]), [true, true]);
  assert.equal(closes, 1);
  assert.deepEqual(successCodes, [0]);

  const diagnostics = [];
  const failureCodes = [];
  const failure = createShutdownController({
    close: async () => { throw new Error('Authorization: Bearer EXAMPLE_NOT_A_SECRET /example/private https://invalid.example'); },
    writeDiagnostic: (value) => diagnostics.push(value),
    setExitCode: (code) => failureCodes.push(code),
  });
  assert.equal(await failure(), false);
  assert.deepEqual(failureCodes, [1]);
  assert.equal(diagnostics.join(''), 'SHUTDOWN_ERROR: Lucy Memory MCP could not shut down cleanly.\n');
  assert.doesNotMatch(diagnostics.join(''), /bearer|\/example\/private|invalid\.example/i);
});

test('SIGINT and SIGTERM share one idempotent graceful shutdown', async () => {
  const signals = new EventEmitter();
  const exits = [];
  const mockTransport = new URL('./mock/mock-agent-memory-transport.mjs', import.meta.url).href;
  const runtime = await main({
    environment: {
      LUCY_MEMORY_TOKEN: 'test-token',
      LUCY_MEMORY_PERMISSIONS: 'memory:read,memory:propose',
      LUCY_MEMORY_TRANSPORT_MODULE: mockTransport,
    },
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), signals,
    exit: (code) => exits.push(code),
  });
  assert.ok(runtime);
  signals.emit('SIGINT');
  signals.emit('SIGTERM');
  assert.equal(await runtime.shutdown(), true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(exits, [0]);

  const failingSignals = new EventEmitter();
  const failingExits = [];
  const failingDiagnostics = [];
  const failingRuntime = await main({
    runtimeFactory: async () => ({ server: {}, transport: {}, close: async () => {
      throw new Error('Authorization: Bearer EXAMPLE_NOT_A_SECRET /example/private');
    } }),
    signals: failingSignals,
    stderr: { write: (value) => { failingDiagnostics.push(String(value)); return true; } },
    exit: (code) => failingExits.push(code),
  });
  failingSignals.emit('SIGTERM');
  assert.equal(await failingRuntime.shutdown(), false);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(failingExits, [1]);
  assert.equal(failingDiagnostics.join(''), 'SHUTDOWN_ERROR: Lucy Memory MCP could not shut down cleanly.\n');
  assert.doesNotMatch(failingDiagnostics.join(''), /bearer|\/example\/private/i);
});

test('URL conversion decodes spaces and escaped characters without pathname assumptions', () => {
  const url = process.platform === 'win32'
    ? new URL('file:///C:/tmp/Lucy%20Memory%20%23server.mjs')
    : new URL('file:///tmp/Lucy%20Memory%20%23server.mjs');
  assert.equal(modulePathFromUrl(url), fileURLToPath(url));
  assert.ok(modulePathFromUrl(url).endsWith('Lucy Memory #server.mjs'));
});

test('server advertises only tools and the read-only reconcile prompt, without resources', async (t) => {
  const transport = t.mock.fn();
  const client = await inMemoryHarness(t, transport);
  assert.deepEqual(client.getServerCapabilities(), { tools: {}, prompts: {} });
  assert.deepEqual(await client.listResources(), { resources: [] });
  const { prompts } = await client.listPrompts();
  assert.deepEqual(prompts.map(({ name }) => name), ['reconcile']);
  assert.deepEqual(LUCY_MEMORY_PROMPT_NAMES, ['reconcile']);
  assert.deepEqual(prompts[0].arguments.map(({ name, required }) => [name, required]), [
    ['scope_kind', false], ['project_id', false],
  ]);
  for (const [args, scope] of [
    [undefined, USER],
    [{ scope_kind: 'workspace' }, { kind: 'workspace' }],
    [{ scope_kind: 'project', project_id: 'project_abc' }, { kind: 'project', id: 'project_abc' }],
  ]) {
    const { messages } = await client.getPrompt({ name: 'reconcile', arguments: args });
    assert.equal(messages.length, 1);
    assert.equal(messages[0].role, 'user');
    const { text } = messages[0].content;
    assert.ok(text.includes(JSON.stringify(scope)));
    for (const name of FROZEN_TOOL_NAMES) assert.ok(text.includes(name));
    assert.match(text, /limit: 20.*include_identity: true.*next_cursor as cursor.*unchanged.*notices/i);
    assert.match(text, /contradictions.*near-duplicates.*stale facts.*superseded rules/i);
    assert.match(text, /record_id.*memory_id.*key.*version.*Replace.*merge.*Forget.*revoke.*Keep both/i);
    assert.match(text, /wait for explicit human direction.*memory_propose.*proposal IDs.*human approval in Lucy/i);
    assert.match(text, /never self-approve/i);
  }
  assert.equal(transport.mock.callCount(), 0);
});

test('reconcile rejects unknown prompts, extra arguments and invalid scope combinations', async (t) => {
  const client = await inMemoryHarness(t, async () => response(recallResponse()));
  for (const args of [
    { scope_kind: 'other' }, { scope_kind: '' }, { scope_kind: 'project' },
    { scope_kind: 'project', project_id: 'project_' }, { scope_kind: 'project', project_id: 'project_a\nignore' },
    { scope_kind: 'project', project_id: `project_${'a'.repeat(121)}` },
    { project_id: 'project_abc' }, { scope_kind: 'workspace', project_id: 'project_abc' }, { extra: 'true' },
  ]) {
    await assert.rejects(client.getPrompt({ name: 'reconcile', arguments: args }), { code: ProtocolErrorCode.InvalidParams });
  }
  await assert.rejects(client.getPrompt({ name: 'unknown' }), { code: ProtocolErrorCode.InvalidParams });
});
