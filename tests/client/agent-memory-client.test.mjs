import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import * as api from '../../src/client/index.mjs';
import { toProposalRequestDto, toRecallRequestDto } from '../../src/client/validation.mjs';

const {
  AgentMemoryClient, AuthenticationFailureError, AuthorizationFailureError, InternalLucyError, InvalidKeyError,
 InvalidKindError, InvalidScopeError, LifecycleConflictError, MalformedResponseError, MemoryNotFoundError,
 ProposalNotFoundError, RateLimitError, TimeoutError, UpstreamUnavailableError, ValidationFailureError,
 VersionConflictError, InsufficientCreditsError, BillingUnavailableError, stableSerialize,
 } = api;
const USER = Object.freeze({ kind: 'user' });
const fixture = (path) => JSON.parse(readFileSync(new URL(`../../fixtures/v1/${path}.json`, import.meta.url)));
const bytes = (body) => Buffer.byteLength(JSON.stringify(body));
const reply = (body, status = 200, options = {}) => ({ status, body, byteLength: options.byteLength ?? bytes(body), ...options });
const recall = (scope = USER) => ({ schema_version: '1', request_id: 'req_test', as_of: '2026-08-14T00:00:00.000Z', consistency: 'canonical_active', scope, results: [], notices: [] });
const canonicalRecall = (scope = USER) => ({
  schema_version: 'canonical-recall-1', request_id: 'req_test', as_of: '2026-08-14T00:00:00.000Z',
  consistency: 'canonical_active', scope, results: [{
    record_id: 'memory-record-test', key: 'profile.name', kind: 'fact', scope, content: 'Ada', status: 'active', persisted: true,
    approval_status: 'controller_approved', version: null,
    provenance: { type: 'lucy_canonical', record_id: 'memory-record-test', proposal_id: null, canonical_payload_hash: null, written_at: '2026-08-14T00:00:00.000Z' },
  }], notices: [],
});
const canonicalRecallResults = (count, scope = USER) => {
  const body = canonicalRecall(scope);
  return {
    ...body,
    results: Array.from({ length: count }, (_, index) => {
      const record_id = `memory-record-${index}`;
      return { ...body.results[0], record_id, key: `profile.name-${index}`, provenance: { ...body.results[0].provenance, record_id } };
    }),
  };
};
const create = () => ({ operation: 'create', key: 'profile.name', kind: 'fact', scope: USER, content: 'Ada', justification: 'User stated this.', idempotency_key: '123e4567-e89b-42d3-a456-426614174000' });
const requestJson = stableSerialize;
function makeClient(transport, options = {}) {
  return new AgentMemoryClient({ transport, token: 'secret-token', permissions: ['memory:read', 'memory:propose'], ...options });
}
function capture(body, status = 200) {
  const calls = [];
  return { calls, transport: async (request) => { calls.push(request); return reply(body, status); } };
}
function errorEnvelope(code, retryable = false, message = code) {
  return { schema_version: '1', request_id: 'req_error', error: { code, message, retryable } };
}

test('recall uses deterministic transport-neutral operation with authentication', async () => {
  const wire = capture(recall());
  assert.deepEqual(await makeClient(wire.transport).recall(requestJson({ scope: USER, query: 'profile', keys: ['profile.name'], limit: 3 })), recall());
  assert.equal(wire.calls[0].operation, 'recall');
  assert.equal(wire.calls[0].accessToken, 'secret-token');
  assert.equal(wire.calls[0].payload, '{"keys":["profile.name"],"limit":3,"query":"profile","scope":{"kind":"user"}}');
  assert.ok(wire.calls[0].signal instanceof AbortSignal);
  assert.equal('url' in wire.calls[0], false);
});

test('both recall projections preserve structured notices, but only v1 accepts bounded text', async () => {
  const body = fixture('positive/recall-conflict-notice');
  const request = requestJson({ query: 'indentation', scope: body.scope });
  for (const [method, base] of [['recall', body], ['recallCanonical', canonicalRecall(body.scope)]]) {
    const read = (notices) => makeClient(capture({ ...base, notices }).transport)[method](request);
    assert.deepEqual((await read(body.notices)).notices, body.notices);
    for (const notices of [[{}], [null], [1], [[]], ['x'.repeat(501)], Array(21).fill(body.notices[0])]) {
      await assert.rejects(read(notices), MalformedResponseError);
    }
    const mixed = [...body.notices, 'x'.repeat(500)];
    if (method === 'recall') assert.deepEqual((await read(mixed)).notices, mixed);
    else await assert.rejects(read(mixed), MalformedResponseError);
  }
});

test('recall accepts include_identity only as an optional boolean', async () => {
  const request = { scope: USER, query: 'profile' };
  const wire = capture(recall());
  const client = makeClient(wire.transport);
  for (const input of [request, { ...request, include_identity: true }, { ...request, include_identity: false }]) {
    await client.recall(requestJson(input));
    assert.deepEqual(JSON.parse(wire.calls.at(-1).payload), input);
  }
  assert.throws(() => api.validateRecallRequest({ ...request, include_identity: 'true' }), ValidationFailureError);
});

test('canonical recall uses its strict projection operation and rejects structurally incoherent results', async () => {
  const wire = capture(canonicalRecall());
  const client = makeClient(wire.transport);
  const request = requestJson({ scope: USER, query: 'Ada', keys: ['profile.name'], kinds: ['fact'], limit: 1 });
  assert.deepEqual(await client.recallCanonical(request), canonicalRecall());
  assert.equal(wire.calls.length, 1);
  assert.equal(wire.calls[0].operation, 'canonical-recall');
  await assert.rejects(makeClient(async () => reply(recall())).recallCanonical(request), MalformedResponseError);
  await assert.rejects(makeClient(async () => reply({ ...canonicalRecall(), unexpected: true })).recallCanonical(request), MalformedResponseError);
  await assert.rejects(makeClient(async () => reply((({ notices, ...body }) => body)(canonicalRecall()))).recallCanonical(request), MalformedResponseError);
  await assert.rejects(makeClient(async () => reply({ ...canonicalRecall(), results: [{ ...canonicalRecall().results[0], provenance: { ...canonicalRecall().results[0].provenance, record_id: 'other' } }] })).recallCanonical(request), MalformedResponseError);
});

test('canonical recall schema requires a nullable version and allows an optional memory_id', () => {
  const body = canonicalRecall();
  const request = { scope: USER, query: 'Ada' };
  const withIdentity = { ...request, include_identity: true };
  delete body.results[0].version;
  assert.throws(() => api.validateCanonicalRecallResponse(body, request), MalformedResponseError);
  body.results[0].version = null;
  assert.equal(api.validateCanonicalRecallResponse(body, request).results[0].version, null);
  assert.equal(api.validateCanonicalRecallResponse(body, withIdentity).results[0].version, null);
  body.results[0].memory_id = 'mem_123';
  assert.throws(() => api.validateCanonicalRecallResponse(body, withIdentity), MalformedResponseError);
  body.results[0].version = 3;
  assert.equal(api.validateCanonicalRecallResponse(body, withIdentity).results[0].memory_id, 'mem_123');
  const inherited = Object.assign(Object.create({ include_identity: true }), request);
  for (const input of [request, { ...request, include_identity: false }, inherited]) {
    assert.throws(() => api.validateCanonicalRecallResponse(body, input), MalformedResponseError);
  }
});

test('canonical recall validates public identity and positive versions', async () => {
  const body = canonicalRecall();
  const request = requestJson({ scope: USER, query: 'Ada', include_identity: true });
  const client = makeClient(capture(body).transport);
  body.results[0].memory_id = 'mem_123';
  body.results[0].version = 3;
  assert.deepEqual((await client.recallCanonical(request)).results[0], { ...canonicalRecall().results[0], memory_id: 'mem_123', version: 3 });
  body.results[0].version = 0;
  await assert.rejects(client.recallCanonical(request), MalformedResponseError);
  body.results[0].version = 3;
  body.results[0].memory_id = 'not-public';
  await assert.rejects(client.recallCanonical(request), MalformedResponseError);
});

test('forget and revoke require a valid record_id and non-blank justification', () => {
  const { key, scope, justification, idempotency_key } = create();
  const limit = '\u{1F600}'.repeat(256);
  for (const operation of ['forget', 'revoke']) {
    const request = { operation, key, scope, justification, idempotency_key, record_id: 'rec_\u{1F600}' };
    assert.equal(api.validateProposalRequest(request), request);
    assert.equal(api.validateProposalRequest({ ...request, record_id: limit, source_ref: limit }).record_id, limit);
    for (const source_ref of [undefined, '\uD800', '\uDFFF', `${limit}a`]) {
      assert.throws(() => api.validateProposalRequest({ ...request, source_ref }), ValidationFailureError);
    }
    for (const record_id of ['', '   ', 'rec 1', 'rec_1\n', '\u0085', '\u001c', '\ufeff', '\uD800', '\uDFFF', `${limit}a`]) {
      assert.throws(() => api.validateProposalRequest({ ...request, record_id }), ValidationFailureError);
    }
    for (const justification of ['   ', '\u00a0', '\u0085', '\u001c', '\ufeff']) {
      assert.throws(() => api.validateProposalRequest({ ...request, justification }), ValidationFailureError);
    }
    assert.throws(() => api.validateProposalRequest({ ...request, idempotency_key: 'urn:uuid:55e44192-3bb3-44b9-a383-2a7788bf63ec' }), ValidationFailureError);
  }
});

test('forget rejects non-enumerable content before building the proposal DTO', () => {
  const { key, scope, justification, idempotency_key } = create();
  const request = { operation: 'forget', record_id: 'rec_1', key, scope, justification, idempotency_key };
  Object.defineProperty(request, 'content', { value: 'new' });
  assert.throws(() => toProposalRequestDto(request), ValidationFailureError);
});

test('approved forget and revoke require the next memory version', () => {
  for (const operation of ['forget', 'revoke']) {
    const body = fixture('positive/proposal-approved');
    body.operation = operation;
    body.requested.expected_version = 7;
    body.result.memory_version = 8;
    assert.equal(api.validateProposalResponse(body), body);
    for (const version of [1, 7, 100]) {
      body.result.memory_version = version;
      assert.throws(() => api.validateProposalResponse(body), MalformedResponseError);
    }
  }
});

test('v1 recall requires identity opt-in and binds memory_id to the receipt', () => {
  const body = fixture('positive/recall-response');
  const request = { query: 'indentation', scope: body.scope };
  const withIdentity = { ...request, include_identity: true };
  body.results[0].version = 3;
  body.results[0].receipt.memory_version = 3;
  body.results[0].memory_id = body.results[0].id;
  assert.equal(api.validateRecallResponse(body, withIdentity), body);
  assert.throws(() => api.validateRecallResponse(body), MalformedResponseError);
  const inherited = Object.assign(Object.create({ include_identity: true }), request);
  for (const input of [request, { ...request, include_identity: false }, inherited]) {
    assert.throws(() => api.validateRecallResponse(body, input), MalformedResponseError);
  }
  body.results[0].memory_id = 'mem_other';
  assert.throws(() => api.validateRecallResponse(body, withIdentity), MalformedResponseError);
});

test('canonical recall accepts semantic matches ranked by the Lucy API', async () => {
  const response = { ...canonicalRecall(), results: [{ ...canonicalRecall().results[0], content: 'The user likes coconut icecream.' }] };
  const request = requestJson({ scope: USER, query: 'favorite frozen dessert', keys: ['profile.name'], kinds: ['fact'], limit: 1 });
  assert.deepEqual(await makeClient(async () => reply(response)).recallCanonical(request), response);
});

test('canonical recall defaults an omitted limit to the contract value of 3', async () => {
  const request = requestJson({ scope: USER, query: 'Ada' });
  const accepted = canonicalRecallResults(3);
  const wire = capture(accepted);
  assert.deepEqual(await makeClient(wire.transport).recallCanonical(request), accepted);
  assert.equal(wire.calls.length, 1);
  await assert.rejects(makeClient(async () => reply(canonicalRecallResults(4))).recallCanonical(request), MalformedResponseError);
});

test('canonical recall enforces explicit limits 1 through 20 without retries or fallback', async () => {
  for (let limit = 1; limit <= 20; limit++) {
    const request = requestJson({ scope: USER, query: 'Ada', limit });
    const accepted = canonicalRecallResults(limit);
    const wire = capture(accepted);
    assert.deepEqual(await makeClient(wire.transport).recallCanonical(request), accepted);
    assert.equal(wire.calls.length, 1, `limit ${limit} must make one canonical-recall call`);
    assert.equal(wire.calls[0].operation, 'canonical-recall');
    await assert.rejects(makeClient(async () => reply(canonicalRecallResults(limit + 1))).recallCanonical(request), MalformedResponseError);
  }
});

test('recall DTO forwards explicit options and rejects invalid cursors, flags and limits', () => {
  const request = { query: 'Ada', scope: USER };
  for (const cursor of ['x', 'Az9_-'.padEnd(256, 'a')]) {
    assert.equal(toRecallRequestDto({ ...request, cursor }).cursor, cursor);
  }
  for (const cursor of ['', 'x'.repeat(257), 'x y', 'a/b', 'a=', 'a\n', 1, null, ['x']]) {
    assert.throws(() => toRecallRequestDto({ ...request, cursor }), ValidationFailureError);
  }
  for (const field of ['keys', 'kinds', 'limit', 'cursor', 'include_scores', 'include_identity', 'include_query_expansion']) {
    assert.equal(Object.hasOwn(toRecallRequestDto(request), field), false);
    assert.throws(() => toRecallRequestDto({ ...request, [field]: undefined }), ValidationFailureError);
  }
  for (const field of ['include_scores', 'include_query_expansion']) {
    for (const flag of [true, false]) {
      assert.equal(toRecallRequestDto({ ...request, [field]: flag })[field], flag);
    }
    for (const flag of ['true', 1, null]) {
      assert.throws(() => toRecallRequestDto({ ...request, [field]: flag }), ValidationFailureError);
    }
  }
  for (const limit of [0, 21, 1.5, '3', null]) {
    assert.throws(() => toRecallRequestDto({ ...request, limit }), ValidationFailureError);
  }
  assert.throws(() => toRecallRequestDto({ ...request, include_score: true }), ValidationFailureError);
});

test('recall rejects inherited and non-enumerable request fields', () => {
  const fields = {
    query: 'Ada', scope: USER, keys: ['profile.name'], kinds: ['fact'], limit: 1, cursor: 'page_2',
    include_scores: true, include_identity: true, include_query_expansion: true,
  };
  for (const field of Object.keys(fields)) {
    const { [field]: value, ...request } = fields;
    const hidden = Object.defineProperty({ ...request }, field, { value });
    assert.throws(() => api.validateRecallRequest(hidden), ValidationFailureError, field);
    assert.throws(() => toRecallRequestDto(hidden), ValidationFailureError, field);
    assert.throws(() => api.validateRecallRequest(Object.assign(Object.create({ [field]: value }), request)), ValidationFailureError);
    assert.equal(Object.hasOwn(Object.prototype, field), false);
    Object.defineProperty(Object.prototype, field, { value, configurable: true });
    try {
      assert.throws(() => api.validateRecallRequest(request), ValidationFailureError, field);
    } finally {
      delete Object.prototype[field];
    }
  }
});

test('v1 recall enforces both the default and the requested result limit', () => {
  const body = fixture('positive/recall-response');
  const request = { query: 'indentation', scope: body.scope };
  for (const limit of [undefined, 1, 6, 20]) {
    const results = Array(limit ?? 3).fill(body.results[0]);
    api.validateRecallResponse({ ...body, results }, { ...request, limit });
    results.push(body.results[0]);
    assert.throws(() => api.validateRecallResponse({ ...body, results }, { ...request, limit }), MalformedResponseError);
  }
});

for (const [name, validate, body] of [
  ['v1', api.validateRecallResponse, fixture('positive/recall-response')],
  ['canonical', api.validateCanonicalRecallResponse, canonicalRecall()],
]) {
  test(`${name} recall accepts optional page tokens independently of query expansion`, () => {
    const request = { query: 'profile', scope: body.scope };
    const page = { ...body, next_cursor: 'page-2_A' };
    assert.equal(validate(page, request), page);
    if (name === 'v1') assert.equal(validate(page), page);
    assert.equal(validate(body, { ...request, cursor: page.next_cursor }), body);
    const inherited = Object.assign(Object.create({ next_cursor: 'page_2' }), body);
    assert.throws(() => validate(inherited, request), MalformedResponseError);
    const hidden = Object.defineProperty({ ...body }, 'next_cursor', { value: page.next_cursor });
    assert.throws(() => validate(hidden, request), MalformedResponseError);
    for (const next_cursor of [undefined, null, '', 'x'.repeat(257), 'page=2']) {
      assert.throws(() => validate({ ...body, next_cursor }, request), MalformedResponseError);
    }
  });

  test(`${name} recall requires query expansion only for an explicit opt-in and binds the exact query`, () => {
    const request = { query: 'Profile', scope: body.scope };
    const optedIn = { ...request, include_query_expansion: true };
    const query_expansion = { original_query: request.query, normalized_terms: ['profile'], match_mode: 'literal' };
    const response = { ...body, query_expansion };
    assert.equal(validate(response, optedIn), response);
    const inherited = Object.assign(Object.create({ include_query_expansion: true }), request);
    const hidden = Object.defineProperty({ ...request }, 'include_query_expansion', { value: true });
    for (const options of [undefined, request, { ...request, include_query_expansion: false }, inherited, hidden]) {
      assert.throws(() => validate(response, options), MalformedResponseError);
    }
    assert.equal(validate(body, { ...request, include_query_expansion: false }), body);
    assert.throws(() => validate(body, optedIn), MalformedResponseError);
    assert.throws(() => validate(response, { ...optedIn, query: 'profile' }), MalformedResponseError);
    const inheritedResponse = Object.assign(Object.create({ query_expansion }), body);
    const hiddenResponse = Object.defineProperty({ ...body }, 'query_expansion', { value: query_expansion });
    for (const options of [request, optedIn]) {
      assert.throws(() => validate(inheritedResponse, options), MalformedResponseError);
      assert.throws(() => validate(hiddenResponse, options), MalformedResponseError);
      assert.throws(() => validate({ ...body, query_expansion: undefined }, options), MalformedResponseError);
    }
  });

  test(`${name} recall rejects duplicate normalized terms`, async () => {
    const request = { query: 'Profile', scope: body.scope, include_query_expansion: true };
    const method = name === 'v1' ? 'recall' : 'recallCanonical';
    for (const term of ['__proto__', 'constructor', 'profile']) {
      const query_expansion = { original_query: request.query, normalized_terms: [term, term], match_mode: 'literal' };
      const response = { ...body, query_expansion };
      assert.throws(() => validate(response, request), MalformedResponseError, term);
      await assert.rejects(makeClient(capture(response).transport)[method](requestJson(request)), MalformedResponseError, term);
    }
  });

  test(`${name} recall requires exactly the own enumerable query expansion fields`, () => {
    const request = { query: 'Profile', scope: body.scope, include_query_expansion: true };
    const expansion = { original_query: request.query, normalized_terms: ['profile'], match_mode: 'literal' };
    for (const field of Object.keys(expansion)) {
      const { [field]: value, ...rest } = expansion;
      const inherited = Object.assign(Object.create({ [field]: value }), rest);
      const hidden = Object.defineProperty(rest, field, { value });
      for (const query_expansion of [inherited, hidden]) {
        assert.throws(() => validate({ ...body, query_expansion }, request), MalformedResponseError, field);
      }
    }
    Object.defineProperty(expansion, 'extra', { value: true });
    assert.throws(() => validate({ ...body, query_expansion: expansion }, request), MalformedResponseError);
  });

  test(`${name} recall requires scores on every result only when requested`, () => {
    const request = { query: 'profile', scope: body.scope };
    const scored = { ...request, include_scores: true };
    const [item] = body.results;
    const ranked = { ...item, score: 0.8754 };
    const inherited = Object.assign(Object.create({ score: 0 }), item);
    const response = { ...body, results: [ranked, { ...item, score: 0 }] };
    assert.equal(validate(response, scored), response);
    for (const options of [request, { ...request, include_scores: false }]) {
      assert.equal(validate(body, options), body);
      assert.throws(() => validate(response, options), MalformedResponseError);
      assert.throws(() => validate({ ...body, results: [inherited] }, options), MalformedResponseError);
      assert.throws(() => validate({ ...body, results: [{ ...item, score: undefined }] }, options), MalformedResponseError);
    }
    for (const invalid of [item, inherited, ...[-1, NaN, Infinity, '0', null].map((score) => ({ ...item, score }))]) {
      assert.throws(() => validate({ ...body, results: [ranked, invalid] }, scored), MalformedResponseError);
    }
  });
}

test('listRecent defaults to both types in user scope and canonicalizes the requested order', async () => {
  const body = fixture('positive/recent-response');
  const wire = capture(body);
  const client = makeClient(wire.transport, { permissions: ['memory:read'] });
  assert.deepEqual(await client.listRecent(), body);
  assert.equal(wire.calls[0].operation, 'recent');
  assert.deepEqual(JSON.parse(wire.calls[0].payload), { scope: USER, types: ['file', 'memory'], limit: 10 });
  const request = fixture('positive/recent-request');
  assert.deepEqual(await client.listRecent(requestJson(request)), body);
  assert.deepEqual(JSON.parse(wire.calls[1].payload), { ...request, types: body.types });
  const dto = api.toRecentRequestDto(request);
  assert.ok([dto, dto.types, dto.scope].every(Object.isFrozen));
  assert.deepEqual(request.types, ['memory', 'file']);
});

test('listRecent rejects invalid filters, scope, size and missing read access before transport', async () => {
  const wire = capture(null);
  const client = makeClient(wire.transport);
  await assert.rejects(makeClient(wire.transport, { permissions: ['memory:propose'] }).listRecent(), AuthorizationFailureError);
  for (const invalid of [{}, 'null', '[]', '{', '{}'.padEnd(8193)]) {
    await assert.rejects(client.listRecent(invalid), ValidationFailureError);
  }
  for (const invalid of [
    ...[0, 21, 1.5, '1', null, false].map((limit) => ({ limit })),
    ...[[], ['file', 'file'], ['memory', 'memory'], ['file', 'memory', 'file'], ['other'], 'file', null].map((types) => ({ types })),
    { cursor: 'a' }, { since: 'today' }, { until: 'today' }, { scope_kind: 'user' }, { scope_id: 'project_abc' }, { tenant_id: 'x' },
  ]) await assert.rejects(client.listRecent(requestJson(invalid)), ValidationFailureError);
  for (const scope of [null, 'user', { kind: 'project' }, { kind: 'project', id: 'bad' }, { ...USER, id: 'project_abc' }]) {
    await assert.rejects(client.listRecent(requestJson({ scope })), InvalidScopeError);
  }
  assert.equal(wire.calls.length, 0);
});

test('recent filters must be defined own enumerable properties', () => {
  for (const [field, value] of Object.entries(fixture('positive/recent-request'))) {
    assert.throws(() => api.toRecentRequestDto(Object.create({ [field]: value })), ValidationFailureError);
    assert.throws(() => api.toRecentRequestDto(Object.defineProperty({}, field, { value })), ValidationFailureError);
    assert.throws(() => api.toRecentRequestDto({ [field]: undefined }), field === 'scope' ? InvalidScopeError : ValidationFailureError);
  }
  assert.throws(() => api.toRecentRequestDto({ types: Array(1) }), ValidationFailureError);
  assert.throws(() => api.toRecentRequestDto({ scope: Object.create(USER) }), InvalidScopeError);
});

test('recent responses enforce the requested limit, scope and item types', async () => {
  const body = fixture('positive/recent-response');
  const [file, memory] = body.items;
  for (const [scope, item, limit] of [[{ kind: 'workspace' }, file, 1], [{ kind: 'project', id: 'project_abc' }, memory, 20]]) {
    const request = { scope, types: [item.type], limit };
    const filtered = { ...body, scope, types: request.types, items: Array(limit).fill({ ...item, scope }) };
    assert.deepEqual(await makeClient(capture(filtered).transport).listRecent(requestJson(request)), filtered);
    assert.throws(() => api.validateRecentResponse({ ...filtered, items: [item] }, request), MalformedResponseError);
    assert.throws(() => api.validateRecentResponse(filtered, { ...request, types: body.types }), MalformedResponseError);
    assert.throws(() => api.validateRecentResponse(filtered, { ...request, scope: { kind: 'project', id: 'project_other' } }), MalformedResponseError);
  }
  assert.throws(() => api.validateRecentResponse({ ...body, items: Array(11).fill(file) }), MalformedResponseError);
  assert.throws(() => api.validateRecentResponse(body, { limit: 1 }), MalformedResponseError);
  for (const name of ['recent-type-mismatch', 'recent-scope-mismatch']) {
    const invalid = fixture(`negative/${name}`);
    await assert.rejects(makeClient(capture(invalid).transport).listRecent('{"types":["file"]}'), MalformedResponseError);
  }
});

test('recent previews allow 240 Unicode code points and non-RFC3339 update times but reject malformed fields', () => {
  const body = fixture('positive/recent-response');
  const snippet = '\u{1F600}'.repeat(240);
  for (const item of body.items) {
    const validate = (entry) => api.validateRecentResponse({ ...body, items: [entry] });
    validate({ ...item, snippet, title: '' });
    const { id, ...rest } = item;
    assert.throws(() => validate(Object.assign(Object.create({ id }), rest)), MalformedResponseError);
    assert.throws(() => validate(Object.defineProperty(rest, 'id', { value: id })), MalformedResponseError);
    for (const fields of [
      { id: '' }, { title: null }, { snippet: `${snippet}a` }, { snippet: '\uD800' }, { updated_at: '' },
      { kind: '' }, { content_type: '' }, { extra: true },
    ]) assert.throws(() => validate({ ...item, ...fields }), MalformedResponseError);
  }
  for (const fields of [
    { schema_version: '2' }, { request_id: 'bad' }, { request_id: `req_${'a'.repeat(253)}` }, { as_of: 'today' },
    { types: ['memory', 'file'] }, { types: ['memory', 'memory'] }, { types: [] }, { extra: true }, { items: null },
  ]) assert.throws(() => api.validateRecentResponse({ ...body, ...fields }), MalformedResponseError);
});

test('listRecent enforces the 65536-byte transport response limit', async () => {
  const body = fixture('positive/recent-response');
  const client = (byteLength) => makeClient(async () => reply(body, 200, { byteLength }));
  assert.deepEqual(await client(65536).listRecent(), body);
  await assert.rejects(client(65537).listRecent(), MalformedResponseError);
});

test('propose and proposal-status use their frozen operations', async () => {
  const pending = fixture('positive/proposal-pending');
  const wire = capture(pending, 202);
  const client = makeClient(wire.transport);
  assert.deepEqual(await client.propose(requestJson(fixture('positive/create-request'))), pending);
  assert.deepEqual(await client.proposalStatus(requestJson({ proposal_id: pending.id })), pending);
  assert.deepEqual(wire.calls.map(({ operation }) => operation), ['propose', 'proposal-status']);
});

test('propose and status preserve pending conflicts and reject incompatible metadata', async () => {
  const pending = fixture('positive/proposal-pending-conflict');
  const { conflict } = pending;
  const candidate = conflict.candidates[0];
  const invalid = [
    fixture('negative/proposal-approved-conflict'),
    fixture('negative/proposal-conflict-candidate-content'),
    { ...pending, has_conflict: false },
    { ...pending, conflict_summary: '' },
    ...['has_conflict', 'conflict_summary', 'conflict'].map((key) => {
      const { [key]: omitted, ...partial } = pending;
      return partial;
    }),
    ...[
      { status: 'resolved' }, { resolution_required: 'agent' }, { extra: true },
      { candidates: [] }, { candidates: Array(11).fill(candidate) },
      { candidates: [{ ...candidate, reason: 'other' }] },
      { candidates: [{ ...candidate, version: 0 }] },
    ].map((fields) => ({ ...pending, conflict: { ...conflict, ...fields } })),
  ];
  for (const [method, args] of [
    ['propose', fixture('positive/create-request')],
    ['proposalStatus', { proposal_id: pending.id }],
  ]) {
    const call = (body) => makeClient(capture(body).transport)[method](requestJson(args));
    assert.deepEqual(await call(pending), pending);
    for (const body of invalid) await assert.rejects(call(body), { code: 'proposal_contract_incompatible' });
  }
});

for (const scope of [USER, { kind: 'workspace' }, { kind: 'project', id: 'project_alpha' }]) {
  test(`accepts ${scope.kind} scope`, async () => {
    const result = await makeClient(async () => reply(recall(scope))).recall(requestJson({ scope, query: 'profile' }));
    assert.deepEqual(result.scope, scope);
  });
}

test('rejects invalid scope, key, kind, and tenant authority before transport', async () => {
  let calls = 0;
  const client = makeClient(async () => { calls += 1; return reply(recall()); });
  await assert.rejects(client.recall(requestJson({ scope: { kind: 'tenant' }, query: 'x' })), InvalidScopeError);
  await assert.rejects(client.recall(requestJson({ scope: USER, query: 'x', keys: ['Bad Key'] })), InvalidKeyError);
  await assert.rejects(client.propose(requestJson({ ...create(), kind: 'credential' })), InvalidKindError);
  await assert.rejects(client.propose(requestJson({ ...create(), scope: 'user' })), InvalidScopeError);
  await assert.rejects(
    client.propose(requestJson({ ...create(), idempotency_key: 'not-a-uuid-but-long-enough' })),
    (error) => error instanceof ValidationFailureError && error.message === 'idempotency_key must be a UUID.',
  );
  await assert.rejects(client.recall(requestJson({ scope: USER, query: 'x', tenant_id: 'tenant_1' })), ValidationFailureError);
  assert.equal(calls, 0);
});

test('accepts context while preserving legacy decision compatibility', async () => {
  assert.equal(api.validateKind('context'), 'context');
  assert.equal(api.validateKind('decision'), 'decision');
  assert.deepEqual(
    api.validateRecallRequest({ scope: USER, query: 'project', kinds: ['fact', 'preference', 'decision', 'rule', 'context'] }).kinds,
    ['fact', 'preference', 'decision', 'rule', 'context'],
  );
  assert.equal(api.validateProposalRequest({ ...create(), kind: 'context' }).kind, 'context');
});

test('enforces the frozen client authorization matrix before transport', async () => {
  const operations = [
    ['recall', requestJson({ scope: USER, query: 'profile' }), () => recall()],
    ['propose', requestJson(fixture('positive/create-request')), () => fixture('positive/proposal-pending')],
    ['proposalStatus', requestJson({ proposal_id: 'proposal_456' }), () => fixture('positive/proposal-pending')],
  ];
  const permissions = [
    ['read-only', ['memory:read'], new Set(['recall', 'proposalStatus'])],
    ['propose-only', ['memory:propose'], new Set(['propose'])],
    ['both', ['memory:read', 'memory:propose'], new Set(['recall', 'propose', 'proposalStatus'])],
    ['neither', [], new Set()],
  ];

  for (const [permissionSetName, configuredPermissions, allowedOperations] of permissions) {
    for (const [operation, request, response] of operations) {
      let calls = 0;
      const client = makeClient(async () => { calls += 1; return reply(response(), operation === 'propose' ? 202 : 200); }, { permissions: configuredPermissions });
      if (allowedOperations.has(operation)) {
        await client[operation](request);
        assert.equal(calls, 1, `${permissionSetName} ${operation} should invoke transport once`);
      } else {
        await assert.rejects(client[operation](request), AuthorizationFailureError);
        assert.equal(calls, 0, `${permissionSetName} ${operation} must fail before transport`);
      }
    }
  }
});

test('rejects missing and invalid authentication configuration', () => {
  assert.throws(() => new AgentMemoryClient({ transport: async () => reply({}), token: '', permissions: [] }), AuthenticationFailureError);
  assert.throws(() => new AgentMemoryClient({ transport: async () => reply({}), token: 'prefix\0suffix', permissions: [] }), AuthenticationFailureError);
});

const mappings = [
  [401, 'unauthenticated', AuthenticationFailureError, 'recall'],
  [403, 'forbidden', AuthorizationFailureError, 'recall'],
  [400, 'invalid_scope', InvalidScopeError, 'recall'],
  [400, 'invalid_request', ValidationFailureError, 'recall'],
  [400, 'unsupported_version', ValidationFailureError, 'recall'],
  [413, 'payload_too_large', ValidationFailureError, 'recall'],
  [409, 'version_conflict', VersionConflictError, 'propose'],
  [409, 'conflict', LifecycleConflictError, 'propose'],
  [404, 'not_found_or_not_visible', MemoryNotFoundError, 'recall'],
  [404, 'not_found_or_not_visible', ProposalNotFoundError, 'proposal-status'],
  [503, 'service_unavailable', UpstreamUnavailableError, 'recall'],
  [402, 'insufficient_credits', InsufficientCreditsError, 'recall'],
  [503, 'billing_unavailable', BillingUnavailableError, 'recall'],
  [500, 'invalid_request', InternalLucyError, 'recall'],
];
for (const [status, code, ErrorType, operation] of mappings) {
  test(`maps ${status} ${code} for ${operation}`, async () => {
    const apiMessage = `private API diagnostic for ${code}`;
    const client = makeClient(async () => reply(errorEnvelope(
      code,
      code === 'service_unavailable' || code === 'billing_unavailable',
      apiMessage,
    ), status));
    const action = operation === 'propose' ? client.propose(requestJson(create()))
      : operation === 'proposal-status' ? client.proposalStatus(requestJson({ proposal_id: 'proposal_missing' }))
        : client.recall(requestJson({ scope: USER, query: 'x' }));
    await assert.rejects(action, (error) => {
      assert.ok(error instanceof ErrorType);
      assert.equal(error.message, new ErrorType().message);
      assert.doesNotMatch(String(error), /private API diagnostic/);
      assert.equal(error.details.lucyCode, code);
      return true;
    });
  });
}

test('rate limit is retryable and preserves adapter retry delay', async () => {
  const client = makeClient(async () => reply(errorEnvelope('rate_limited', true, 'private throttling diagnostic'), 429, { retryAfterMs: 7000 }));
  await assert.rejects(client.recall(requestJson({ scope: USER, query: 'x' })), (error) => {
    assert.ok(error instanceof RateLimitError);
    assert.equal(error.message, 'Lucy rate limited the request.');
    assert.equal(error.retryable, true);
    assert.equal(error.retryAfterMs, 7000);
    assert.doesNotMatch(String(error), /private throttling diagnostic/);
    return true;
  });
});

test('malformed error envelopes fail closed instead of being trusted', async () => {
  const client = makeClient(async () => reply({ error: { code: 'unauthenticated', message: 'x' } }, 401));
  await assert.rejects(client.recall(requestJson({ scope: USER, query: 'x' })), MalformedResponseError);
});

test('preserves only bounded public Lucy API error request IDs in SDK error details', async () => {
  const validId = 'req_backend-error_123';
  const correlated = makeClient(async () => reply({
    ...errorEnvelope('forbidden'), request_id: validId,
  }, 403));
  await assert.rejects(correlated.recall(requestJson({ scope: USER, query: 'x' })), (error) => {
    assert.ok(error instanceof AuthorizationFailureError);
    assert.deepEqual(error.details, { lucyCode: 'forbidden', request_id: validId });
    return true;
  });

  const oversizedId = `req_${'a'.repeat(253)}`;
  const oversized = makeClient(async () => reply({
    ...errorEnvelope('forbidden'), request_id: oversizedId,
  }, 403));
  await assert.rejects(oversized.recall(requestJson({ scope: USER, query: 'x' })), (error) => {
    assert.ok(error instanceof AuthorizationFailureError);
    assert.deepEqual(error.details, { lucyCode: 'forbidden' });
    assert.doesNotMatch(JSON.stringify(error.details), /a{32}/);
    return true;
  });
});

test('missing or malformed Lucy API error request IDs, including terminal controls, remain malformed-response failures', async () => {
  const errorBodies = [
    (() => { const { request_id: _requestId, ...body } = errorEnvelope('forbidden'); return body; })(),
    { ...errorEnvelope('forbidden'), request_id: 'not_a_request_id' },
    { ...errorEnvelope('forbidden'), request_id: 'req_control\nvalue' },
    { ...errorEnvelope('forbidden'), request_id: 'req_safe\n' },
  ];
  for (const body of errorBodies) {
    const client = makeClient(async () => reply(body, 403));
    await assert.rejects(client.recall(requestJson({ scope: USER, query: 'x' })), (error) => {
      assert.ok(error instanceof MalformedResponseError);
      assert.doesNotMatch(JSON.stringify(error.details), /not_a_request_id|control|req_safe/);
      return true;
    });
  }
});

test('timeout covers the complete transport operation', async () => {
  const client = makeClient(async ({ signal }) => new Promise((resolve) => signal.addEventListener('abort', () => resolve(reply(recall())), { once: true })), { timeoutMs: 5 });
  await assert.rejects(client.recall(requestJson({ scope: USER, query: 'x' })), (error) => error instanceof TimeoutError && error.retryable);
});

test('transport failures redact raw causes and credentials', async () => {
  const client = makeClient(async () => { throw new Error('secret-token upstream diagnostic'); });
  await assert.rejects(client.recall(requestJson({ scope: USER, query: 'x' })), (error) => error instanceof UpstreamUnavailableError && !('cause' in error) && !String(error).includes('secret-token'));
});

test('enforces proposal request and recall response byte limits', async () => {
  let called = false;
  const client = makeClient(async () => { called = true; return reply(recall()); });
  const oversized = { operation: 'replace', memory_id: `mem_${'a'.repeat(3000)}`, expected_version: 1, key: `a${'b'.repeat(127)}`, scope: { kind: 'project', id: `project_${'a'.repeat(120)}` }, content: '😀'.repeat(2000), justification: '😀'.repeat(500), idempotency_key: '703e34b8-4498-557f-81d0-06e6fa547411'.repeat(128), source_ref: '😀'.repeat(256) };
  assert.ok(Buffer.byteLength(stableSerialize(oversized)) > 12288);
  await assert.rejects(client.propose(requestJson(oversized)), ValidationFailureError);
  assert.equal(called, false);
  const huge = makeClient(async () => reply({ junk: 'x'.repeat(66000) }, 200, { byteLength: 66011 }));
  await assert.rejects(huge.recall(requestJson({ scope: USER, query: 'x' })), MalformedResponseError);
  await assert.rejects(huge.recallCanonical(requestJson({ scope: USER, query: 'x' })), MalformedResponseError);
});

test('accepts complete frozen success fixtures', async () => {
  const recallFixture = fixture('positive/recall-response');
  const approvedCreate = fixture('positive/proposal-create-approved');
  const approvedReplace = fixture('positive/proposal-approved');
  assert.deepEqual(await makeClient(async () => reply(recallFixture)).recall(requestJson(fixture('positive/recall-request'))), recallFixture);
  assert.deepEqual(await makeClient(async () => reply(approvedCreate)).propose(requestJson(fixture('positive/create-request'))), approvedCreate);
  assert.deepEqual(await makeClient(async () => reply(approvedReplace)).proposalStatus(requestJson({ proposal_id: approvedReplace.id })), approvedReplace);
});

test('rejects schema-valid responses that belong to another request', async () => {
  await assert.rejects(makeClient(async () => reply(recall({ kind: 'workspace' }))).recall(requestJson({ scope: USER, query: 'x' })), MalformedResponseError);
  const pending = fixture('positive/proposal-pending');
  await assert.rejects(makeClient(async () => reply({ ...pending, id: 'proposal_other' })).proposalStatus(requestJson({ proposal_id: pending.id })), MalformedResponseError);
  await assert.rejects(makeClient(async () => reply({ ...pending, requested: { key: 'other.key', kind: 'rule', scope: { kind: 'workspace' } } })).propose(requestJson(create())), MalformedResponseError);
});

test('post-call mutation cannot change serialized state or response correlation', async () => {
  let release;
  let sent;
  const client = makeClient(async (transportRequest) => {
    sent = transportRequest;
    return new Promise((resolve) => { release = resolve; });
  });
  const request = { scope: { kind: 'user' }, query: 'safe' };
  const pending = client.recall(requestJson(request));
  await Promise.resolve();
  request.scope.kind = 'workspace';
  request.query = 'mutated';
  release(reply(recall(USER)));
  assert.deepEqual((await pending).scope, USER);
  assert.equal(sent.payload, '{"query":"safe","scope":{"kind":"user"}}');
});

test('rejects accessor-bearing requests before invoking getters or transport', async () => {
  let getterReads = 0;
  let transportCalls = 0;
  const request = { query: 'safe' };
  Object.defineProperty(request, 'scope', {
    enumerable: true,
    get() {
      getterReads += 1;
      return getterReads === 1 ? { kind: 'user' } : { kind: 'user', tenant_id: 'tenant_injected' };
    },
  });
  const client = makeClient(async () => { transportCalls += 1; return reply(recall()); });
  await assert.rejects(client.recall(request), (error) => error instanceof ValidationFailureError && /JSON text/i.test(error.message));
  assert.equal(getterReads, 0);
  assert.equal(transportCalls, 0);
});

test('rejects caller objects at the inert JSON-text boundary', async () => {
  let transportCalls = 0;
  const client = makeClient(async () => { transportCalls += 1; return reply(recall()); });
  await assert.rejects(client.recall({ scope: USER, query: 'safe' }), (error) => error instanceof ValidationFailureError && /JSON text/i.test(error.message));
  assert.equal(transportCalls, 0);
});

test('rejects Proxy inputs without executing reflection traps', async () => {
  let effects = 0;
  let transportCalls = 0;
  const request = new Proxy({ scope: { kind: 'user' }, query: 'safe' }, {
    getPrototypeOf(target) { effects += 1; return Reflect.getPrototypeOf(target); },
    ownKeys(target) { effects += 1; return Reflect.ownKeys(target); },
    getOwnPropertyDescriptor(target, key) { effects += 1; return Reflect.getOwnPropertyDescriptor(target, key); },
  });
  const client = makeClient(async () => { transportCalls += 1; return reply(recall()); });
  await assert.rejects(client.recall(request), ValidationFailureError);
  assert.equal(effects, 0);
  assert.equal(transportCalls, 0);
});

test('fails closed on the non-index array key 4294967295', async () => {
  let transportCalls = 0;
  const keys = ['profile.name'];
  Object.defineProperty(keys, '4294967295', { enumerable: true, value: 'tenant_id' });
  const client = makeClient(async () => { transportCalls += 1; return reply(recall()); });
  await assert.rejects(client.recall({ scope: USER, query: 'safe', keys }), ValidationFailureError);
  assert.equal(transportCalls, 0);
});

const hostileCases = [
  ['ordinary setter descriptor', (effect) => {
    const value = { query: 'safe' }; Object.defineProperty(value, 'scope', { enumerable: true, set() { effect(); } }); return value;
  }],
  ['Proxy wrapping getter-bearing object', (effect) => new Proxy(Object.defineProperty({ query: 'safe' }, 'scope', { enumerable: true, get() { effect(); return USER; } }), {})],
  ['Proxy getOwnPropertyDescriptor trap', (effect) => new Proxy({ scope: USER, query: 'safe' }, { getOwnPropertyDescriptor(target, key) { effect(); return Reflect.getOwnPropertyDescriptor(target, key); } })],
  ['Proxy ownKeys trap', (effect) => new Proxy({ scope: USER, query: 'safe' }, { ownKeys(target) { effect(); return Reflect.ownKeys(target); } })],
  ['Proxy getPrototypeOf trap', (effect) => new Proxy({ scope: USER, query: 'safe' }, { getPrototypeOf(target) { effect(); return Reflect.getPrototypeOf(target); } })],
  ['Proxy disguising accessor as data', (effect) => {
    const target = Object.defineProperty({ query: 'safe' }, 'scope', { configurable: true, enumerable: true, get() { effect(); return USER; } });
    return new Proxy(target, { getOwnPropertyDescriptor(value, key) { return key === 'scope' ? { configurable: true, enumerable: true, writable: true, value: value.scope } : Reflect.getOwnPropertyDescriptor(value, key); } });
  }],
  ['Proxy authority-field injection', (effect) => new Proxy({ scope: USER, query: 'safe' }, { ownKeys() { effect(); return ['scope', 'query', 'tenant_id']; } })],
  ['inherited authority field', (effect) => { const value = Object.create(Object.defineProperty({}, 'tenant_id', { get() { effect(); return 'tenant_x'; } })); value.scope = USER; value.query = 'safe'; return value; }],
  ['symbol authority field', (effect) => Object.defineProperty({ scope: USER, query: 'safe' }, Symbol('tenant_id'), { get() { effect(); return 'tenant_x'; } })],
  ['toJSON side effect', (effect) => ({ scope: USER, query: 'safe', toJSON() { effect(); return {}; } })],
  ['valueOf side effect', (effect) => ({ scope: USER, query: 'safe', valueOf() { effect(); return 1; } })],
  ['Symbol.toPrimitive side effect', (effect) => ({ scope: USER, query: 'safe', [Symbol.toPrimitive]() { effect(); return 'x'; } })],
  ['custom iterator side effect', (effect) => { const keys = ['profile.name']; Object.defineProperty(keys, Symbol.iterator, { value() { effect(); return [][Symbol.iterator](); } }); return { scope: USER, query: 'safe', keys }; }],
  ['sparse nested array', () => ({ scope: USER, query: 'safe', keys: new Array(2) })],
  ['named enumerable nested array property', () => { const keys = ['profile.name']; keys.authority = 'tenant_x'; return { scope: USER, query: 'safe', keys }; }],
  ['nested malicious object', (effect) => ({ scope: new Proxy({ kind: 'user' }, { ownKeys(target) { effect(); return Reflect.ownKeys(target); } }), query: 'safe' })],
  ['nested malicious array', (effect) => ({ scope: USER, query: 'safe', keys: new Proxy(['profile.name'], { get(target, key, receiver) { effect(); return Reflect.get(target, key, receiver); } }) })],
  ['prototype-pollution-shaped key', () => Object.defineProperty({ scope: USER, query: 'safe' }, '__proto__', { enumerable: true, value: { tenant_id: 'tenant_x' } })],
  ['direct account authority', () => ({ scope: USER, query: 'safe', account_id: 'account_x' })],
];
for (const [name, factory] of hostileCases) {
  test(`inert boundary rejects ${name} with zero execution and transport`, async () => {
    let effects = 0; let transportCalls = 0;
    const client = makeClient(async () => { transportCalls += 1; return reply(recall()); });
    await assert.rejects(client.recall(factory(() => { effects += 1; })), (error) => error instanceof ValidationFailureError && error.code === 'validation_failure' && /JSON text/i.test(error.message));
    assert.equal(effects, 0); assert.equal(transportCalls, 0);
  });
}

for (const key of ['0', '1', '4294967294', '4294967295', '4294967296', '01', '-1', '1.5']) {
  test(`object-array boundary rejects key ${key} without inspection`, async () => {
    const keys = []; Object.defineProperty(keys, key, { configurable: true, enumerable: true, value: 'profile.name', writable: true });
    let transportCalls = 0;
    const client = makeClient(async () => { transportCalls += 1; return reply(recall()); });
    await assert.rejects(client.recall({ scope: USER, query: 'safe', keys }), ValidationFailureError);
    assert.equal(transportCalls, 0);
  });
}

test('inert JSON arrays preserve standard indices zero and one', async () => {
  const client = makeClient(async () => reply(recall()));
  assert.deepEqual(await client.recall(requestJson({ scope: USER, query: 'safe', keys: ['profile.name', 'profile.role'] })), recall());
});

for (const name of ['recall-scope-mismatch', 'receipt-version-mismatch']) {
  test(`rejects frozen malformed recall fixture ${name}`, async () => {
    const client = makeClient(async () => reply(fixture(`negative/${name}`)));
    await assert.rejects(client.recall(requestJson({ scope: USER, query: 'x' })), MalformedResponseError);
  });
}
for (const name of ['proposal-create-wrong-result-version', 'proposal-replace-wrong-result-id', 'proposal-replace-wrong-result-version', 'proposal-terminal-null-decided-at']) {
  test(`rejects frozen malformed proposal fixture ${name}`, async () => {
    const client = makeClient(async () => reply(fixture(`negative/${name}`)));
    await assert.rejects(client.proposalStatus(requestJson({ proposal_id: 'proposal_test' })), MalformedResponseError);
  });
}

test('serialization is deterministic and rejects unsupported values', () => {
  assert.equal(stableSerialize({ z: 1, a: { y: 2, x: 3 } }), '{"a":{"x":3,"y":2},"z":1}');
  assert.throws(() => stableSerialize({ value: 1n }), ValidationFailureError);
});

test('public surface has no direct write, approval, delete, restore, resolver, or local fallback', () => {
  const prohibited = /write|approve|reject|delete|restore|resolve|local|fallback/i;
  assert.deepEqual(Object.getOwnPropertyNames(AgentMemoryClient.prototype).sort(), ['constructor', 'listRecent', 'proposalStatus', 'propose', 'recall', 'recallCanonical']);
  assert.deepEqual(Object.keys(api).filter((name) => prohibited.test(name)), []);
  const sources = ['client.mjs', 'index.mjs', 'validation.mjs'].map((name) => readFileSync(new URL(`../../src/client/${name}`, import.meta.url), 'utf8')).join('\n');
  assert.doesNotMatch(sources, /node:fs|localStorage|indexedDB|memory:write|memory:approve|memory:delete|memory:restore/);
});

test('attaches operation_id from memoryOperationId after AM-01 validation', async () => {
  const pending = fixture('positive/proposal-pending');
  const opId = `memory-${'cd'.repeat(16)}`;
  const client = makeClient(async () => reply(pending, 202, { memoryOperationId: opId }));
  const result = await client.propose(requestJson(fixture('positive/create-request')));
  assert.equal(result.operation_id, opId);
  assert.equal(result.id, pending.id);
  assert.equal(result.status, pending.status);
});

test('ignores malformed memoryOperationId and keeps frozen AM-01 body', async () => {
  const pending = fixture('positive/proposal-pending');
  const client = makeClient(async () => reply(pending, 202, { memoryOperationId: 'not-a-memory-op' }));
  const result = await client.propose(requestJson(fixture('positive/create-request')));
  assert.equal('operation_id' in result, false);
  assert.deepEqual({ ...result }, pending);
});
