import assert from 'node:assert/strict';
import test from 'node:test';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { AgentMemoryClient } from '../../src/client/client.mjs';
import { createLucyHttpTransport } from '../../src/client/http-transport.mjs';
import { createLucyMemoryMcpServer, LUCY_MEMORY_TOOL_NAMES } from '../../src/mcp/server.mjs';
import { listenIsolatedAm01 } from './isolated-am01-authority.mjs';

const USER = { kind: 'user' };

test('Wave 4 isolated E2E: MCP client, HTTP transport, AM-01 authority', async (t) => {
  const lucy = await listenIsolatedAm01({ token: 'e2e-token' });
  t.after(() => lucy.close());

  const transport = createLucyHttpTransport({ baseUrl: lucy.baseUrl, allowInsecureLoopback: true, maxRetries: 0 });
  const client = new AgentMemoryClient({
    transport,
    token: 'e2e-token',
    permissions: ['memory:read', 'memory:propose'],
  });
  const server = await createLucyMemoryMcpServer({ client });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const mcp = new Client({ name: 'wave4-e2e', version: '1.0.0' });
  await server.connect(serverTransport);
  await mcp.connect(clientTransport);
  t.after(async () => { await mcp.close(); await server.close(); });

  const listed = await mcp.listTools();
  assert.deepEqual(listed.tools.map((tool) => tool.name), [...LUCY_MEMORY_TOOL_NAMES]);
  const proposalSchema = listed.tools.find((tool) => tool.name === 'memory_propose').inputSchema;
  assert.deepEqual(proposalSchema.oneOf.flatMap(({ properties }) => properties.operation.enum ?? properties.operation.const),
    ['create', 'replace', 'forget', 'revoke']);
  assert.equal(proposalSchema.oneOf[1].properties.memory_id.$ref, '#/$defs/common/$defs/memoryId');
  assert.equal(proposalSchema.$defs.common.$defs.memoryId.pattern, '^mem_[A-Za-z0-9_-]+$');

  const emptyResult = await mcp.callTool({
    name: 'memory_recall', arguments: { query: 'name', scope: USER, keys: ['profile.name'] },
  });
  const empty = emptyResult.structuredContent;
  assert.equal(empty.results.length, 0);

  const proposed = await mcp.callTool({ name: 'memory_propose', arguments: {
    operation: 'create',
    key: 'profile.name',
    kind: 'fact',
    scope: USER,
    content: 'Ada Lovelace',
    justification: 'user stated preferred name',
    idempotency_key: '906ded27-ae5b-5012-8088-48623eb73b14',
  } });
  const pending = proposed.structuredContent;
  assert.equal(pending.status, 'pending');
  assert.equal(pending.result, null);

  const repeated = await mcp.callTool({ name: 'memory_propose', arguments: {
    operation: 'create', key: 'profile.name', kind: 'fact', scope: USER,
    content: 'Ada Lovelace', justification: 'user stated preferred name',
    idempotency_key: '906ded27-ae5b-5012-8088-48623eb73b14',
  } });
  assert.equal(repeated.structuredContent.id, pending.id, 'idempotent retry returns the original proposal');

  const stillPendingResult = await mcp.callTool({
    name: 'memory_proposal_status', arguments: { proposal_id: pending.id },
  });
  assert.equal(stillPendingResult.structuredContent.status, 'pending');

  const stillEmptyResult = await mcp.callTool({
    name: 'memory_recall', arguments: { query: 'name', scope: USER, keys: ['profile.name'] },
  });
  assert.equal(stillEmptyResult.structuredContent.results.length, 0, 'pending is not recallable');

  const approved = lucy.approve(pending.id);
  assert.equal(approved.status, 200);
  assert.equal(approved.body.status, 'approved');

  const statusApprovedResult = await mcp.callTool({
    name: 'memory_proposal_status', arguments: { proposal_id: pending.id },
  });
  const statusApproved = statusApprovedResult.structuredContent;
  assert.equal(statusApproved.status, 'approved');
  assert.equal(statusApproved.result.memory_version, 1);

  const recalledResult = await mcp.callTool({
    name: 'memory_recall', arguments: { query: 'name', scope: USER, keys: ['profile.name'] },
  });
  assert.equal(recalledResult.isError, undefined, recalledResult.content?.[0]?.text);
  const recalled = recalledResult.structuredContent;
  assert.equal(recalled.results.length, 1);
  assert.equal(recalled.results[0].content, 'Ada Lovelace');
  assert.equal(recalled.results[0].version, 1);
  assert.equal('memory_id' in recalled.results[0], false);
  assert.equal(recalled.results[0].approval_status, 'approved');
  assert.equal(recalled.results[0].provenance.proposal_id, pending.id);

  const replacePending = await client.propose(JSON.stringify({
    operation: 'replace',
    memory_id: recalled.results[0].record_id,
    expected_version: 1,
    key: 'profile.name',
    scope: USER,
    content: 'Ada King',
    justification: 'user corrected name',
    idempotency_key: '0f72e675-8488-515d-bf92-73d48aa375dc',
  }));
  assert.equal(replacePending.status, 'pending');

  const stillV1 = await client.recallCanonical(JSON.stringify({ query: 'name', scope: USER, keys: ['profile.name'] }));
  assert.equal(stillV1.results[0].version, 1);

  const replaceApproved = lucy.approve(replacePending.id);
  assert.equal(replaceApproved.status, 200);
  assert.equal(replaceApproved.body.result.memory_version, 2);
  assert.equal(replaceApproved.body.result.memory_id, recalled.results[0].record_id);

  const recallWithIdentity = { query: 'name', scope: USER, keys: ['profile.name'], include_identity: true };
  const v2 = (await mcp.callTool({ name: 'memory_recall', arguments: recallWithIdentity })).structuredContent;
  assert.equal(v2.results.length, 1);
  assert.equal(v2.results[0].memory_id, replaceApproved.body.result.memory_id);
  assert.equal(v2.results[0].version, 2);
  assert.equal(v2.results[0].content, 'Ada King');
  assert.equal(v2.results[0].record_id, recalled.results[0].record_id);
  assert.equal(v2.results[0].provenance.proposal_id, replacePending.id);

  const stale = client.propose(JSON.stringify({
    operation: 'replace',
    memory_id: recalled.results[0].record_id,
    expected_version: 1,
    key: 'profile.name',
    scope: USER,
    content: 'stale',
    justification: 'should conflict',
    idempotency_key: 'a573e2b1-f145-56d3-b888-52b5aef3b1ef',
  }));
  const stalePending = await stale;
  const staleApprove = lucy.approve(stalePending.id);
  assert.equal(staleApprove.status, 409);

  const { record_id, memory_id, key, scope, version } = v2.results[0];
  const forget = await mcp.callTool({ name: 'memory_propose', arguments: {
    operation: 'forget', record_id, key, scope, justification: 'User asked to forget their name',
    idempotency_key: 'a9bb9bec-b4fa-43ea-b8cc-1869dae20a26',
  } });
  const forgetPending = forget.structuredContent;
  assert.equal(forgetPending.status, 'pending');
  assert.equal(forgetPending.requested.memory_id, memory_id);
  assert.equal(forgetPending.requested.expected_version, version);
  assert.equal(lucy.approve(forgetPending.id).status, 200);
  const status = await mcp.callTool({
    name: 'memory_proposal_status', arguments: { proposal_id: forgetPending.id },
  });
  assert.equal(status.structuredContent.status, 'approved');
  assert.equal(status.structuredContent.result.memory_id, memory_id);
  assert.equal(status.structuredContent.result.memory_version, forgetPending.requested.expected_version + 1);
  const afterForget = await mcp.callTool({ name: 'memory_recall', arguments: recallWithIdentity });
  assert.deepEqual(afterForget.structuredContent.results, []);

  const second = await mcp.callTool({ name: 'memory_propose', arguments: {
    operation: 'create', key: 'profile.color', kind: 'preference', scope: USER,
    content: 'Blue', justification: 'User stated preferred color',
    idempotency_key: 'a6072b2f-c57e-40a5-972a-a4bd1b1e8fe3',
  } });
  assert.equal(lucy.approve(second.structuredContent.id).status, 200);
  const recallColor = { query: 'color', scope: USER, keys: ['profile.color'], include_identity: true };
  const [color] = (await mcp.callTool({ name: 'memory_recall', arguments: recallColor })).structuredContent.results;
  const revoke = await mcp.callTool({ name: 'memory_propose', arguments: {
    operation: 'revoke', memory_id: color.memory_id, key: color.key, scope: color.scope,
    justification: 'User withdrew their color preference',
    idempotency_key: '654bbdff-5767-469e-987e-d419a5c4ad2f',
  } });
  const revokePending = revoke.structuredContent;
  assert.equal(revokePending.requested.expected_version, color.version);
  assert.equal(lucy.approve(revokePending.id).status, 200);
  const revoked = await mcp.callTool({ name: 'memory_proposal_status', arguments: { proposal_id: revokePending.id } });
  assert.equal(revoked.structuredContent.status, 'approved');
  assert.equal(revoked.structuredContent.result.memory_id, color.memory_id);
  assert.equal(revoked.structuredContent.result.memory_version, revokePending.requested.expected_version + 1);
  const afterRevoke = await mcp.callTool({ name: 'memory_recall', arguments: recallColor });
  assert.deepEqual(afterRevoke.structuredContent.results, []);
});
