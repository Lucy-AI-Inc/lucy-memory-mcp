import assert from 'node:assert/strict';
import test from 'node:test';
import { AgentMemoryClient } from '../../src/client/index.mjs';
import { createOperabilityEmitter, hostedMcpDisabledResponse, versionEvidence } from '../../src/operability.mjs';

const USER = { kind: 'user' };
const recall = { schema_version: '1', request_id: 'req_test', as_of: '2026-08-14T00:00:00.000Z', consistency: 'canonical_active', scope: USER, results: [], notices: [] };

test('telemetry is allowlisted and excludes credentials and memory content', async () => {
  const records = [];
  const emit = createOperabilityEmitter({ write: (record) => records.push(record), workspaceId: 'workspace-secret', workspaceSalt: '0123456789abcdef' });
  const client = new AgentMemoryClient({
    token: 'Bearer secret-token',
    permissions: ['memory:read'],
    onOperabilityEvent: emit,
    transport: async (request) => {
      assert.match(request.accessToken, /secret-token/);
      return { status: 200, body: recall, byteLength: Buffer.byteLength(JSON.stringify(recall)) };
    },
  });
  await client.recall(JSON.stringify({ query: 'private recall query', scope: USER, limit: 1 }));
  const serialized = JSON.stringify(records);
  for (const secret of ['secret-token', 'private recall query', 'workspace-secret', 'authorization', 'results']) assert.doesNotMatch(serialized, new RegExp(secret));
  assert.equal(records[0].event, 'upstream');
  assert.equal(records[0].outcome, 'success');
});

test('recent tool and upstream operations are allowlisted without item data', () => {
  const emit = createOperabilityEmitter({ write: () => {} });
  for (const [event, operation] of [['tool', 'memory_list_recent'], ['upstream', 'recent']]) {
    const record = emit({ event, operation, outcome: 'success', duration_ms: 1, items: ['private'] });
    assert.equal(record.operation, operation);
    assert.equal('items' in record, false);
  }
  assert.throws(() => emit({ event: 'tool', operation: 'memory_list', outcome: 'success', duration_ms: 1 }), TypeError);
});

test('observer failures cannot alter upstream results', async () => {
  for (const onOperabilityEvent of [
    () => { throw new Error('observer failed'); },
    async () => { throw new Error('observer failed'); },
  ]) {
    const client = new AgentMemoryClient({
      token: 'token',
      permissions: ['memory:read'],
      onOperabilityEvent,
      transport: async () => ({ status: 200, body: recall, byteLength: Buffer.byteLength(JSON.stringify(recall)) }),
    });
    assert.deepEqual(await client.recall(JSON.stringify({ query: 'safe', scope: USER, limit: 1 })), recall);
  }
});

test('metrics are deeply frozen and the only metadata envelope', () => {
  const emit = createOperabilityEmitter({ write: () => {} });
  const record = emit({ event: 'tool', operation: 'memory_recall', outcome: 'success', duration_ms: 1.25 });
  const { metrics } = record;
  assert.deepEqual(Object.keys(record).filter((key) => typeof record[key] === 'object'), ['metrics']);
  assert.ok(Number.isSafeInteger(metrics.timestamp));
  assert.deepEqual(metrics, {
    timestamp: metrics.timestamp,
    namespace: 'Lucy/HostedMCP',
    dimensions: ['service', 'event', 'operation', 'outcome'],
    definitions: [
      { name: 'DurationMs', unit: 'Milliseconds' },
      { name: 'Count', unit: 'Count' },
      { name: 'Throttled', unit: 'Count' },
      { name: 'AuthenticationFailure', unit: 'Count' },
      { name: 'UpstreamError', unit: 'Count' },
    ],
  });
  assert.ok([metrics, metrics.dimensions, metrics.definitions, ...metrics.definitions].every(Object.isFrozen));
  assert.equal(record.DurationMs, 1.25);
  assert.equal(record.Count, 1);
});

test('auth, throttle, and upstream errors emit bounded metrics only', () => {
  const records = [];
  const emit = createOperabilityEmitter({ write: (record) => records.push(record) });
  emit({ event: 'upstream', operation: 'recall', outcome: 'error', duration_ms: 2, error_code: 'authentication_failure', status: 401 });
  emit({ event: 'upstream', operation: 'recall', outcome: 'error', duration_ms: 3, error_code: 'rate_limit', status: 429, throttled: true });
  assert.equal(records[0].AuthenticationFailure, 1);
  assert.equal(records[0].UpstreamError, 1);
  assert.equal(records[1].Throttled, 1);
  assert.equal(records[1].status, 429);
});

test('package and image evidence are independent and validated', () => {
  assert.deepEqual(versionEvidence({ LUCY_MCP_IMAGE_DIGEST: 'not-a-digest', LUCY_MCP_IMAGE_GIT_SHA: 'bad' }), { package_version: '0.2.4' });
  const digest = `sha256:${'a'.repeat(64)}`;
  const evidence = versionEvidence({ LUCY_MCP_IMAGE_DIGEST: digest, LUCY_MCP_IMAGE_GIT_SHA: 'b'.repeat(40) });
  assert.equal(evidence.package_version, '0.2.4');
  assert.equal(evidence.image_digest, digest);
});

test('disabled hosted MCP returns a stable 503 error', () => {
  const disabled = hostedMcpDisabledResponse();
  assert.equal(disabled.status, 503);
  assert.deepEqual(JSON.parse(disabled.body), {
    error: { code: 'hosted_mcp_disabled', message: 'Hosted Lucy Memory MCP is disabled.' },
  });
});
