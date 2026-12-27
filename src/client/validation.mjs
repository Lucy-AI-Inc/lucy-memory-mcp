import { compilePublicSchemas, isExpectedVersionSuccessor, SCHEMA_BASE } from '../../scripts/lib/am01.mjs';
import {
  InvalidKeyError, InvalidKindError, InvalidScopeError, MalformedResponseError,
  ProposalContractIncompatibilityError, ValidationFailureError,
} from './errors.mjs';

export const MEMORY_KINDS = Object.freeze(['fact', 'preference', 'decision', 'rule', 'context']);
export const MEMORY_LIFECYCLES = Object.freeze(['active', 'superseded', 'revoked', 'forgotten']);
export const PROPOSAL_LIFECYCLES = Object.freeze(['pending', 'approved', 'rejected', 'expired', 'superseded']);
export const SCOPE_KINDS = Object.freeze(['user', 'workspace', 'project']);
const RECENT_TYPES = Object.freeze(['file', 'memory']);
const registry = await compilePublicSchemas();
const schema = (name) => registry.ajv.getSchema(`${SCHEMA_BASE}${name}.schema.json`);
const KEY = /^[a-z](?:[a-z0-9]|[._-](?=[a-z0-9])){0,127}$/;
const PROJECT = /^project_[A-Za-z0-9_-]+$/;
const MEMORY = /^mem_[A-Za-z0-9_-]+$/;
const NON_WS = /[^\t\n\v\f\r \u001c-\u001f\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]/;
const RECORD_ID = new RegExp(`^${NON_WS.source}+$`);
const PROPOSAL = /^proposal_[A-Za-z0-9_-]+$/;
const IDEMPOTENCY = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const AUTHORITY = new Set(['tenant', 'tenantid', 'tenantauthority', 'account', 'accountid', 'accountauthority']);
const isOwnEnumerable = (value, key) => Object.prototype.propertyIsEnumerable.call(value, key);

function plain(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}
function object(value, label) {
  if (!plain(value)) throw new ValidationFailureError(`${label} must be a plain object.`);
}
function allowed(value, keys, label) {
  const extra = Reflect.ownKeys(value).filter((key) => !keys.has(key)).map(String);
  if (extra.length) throw new ValidationFailureError(`${label} contains unsupported fields: ${extra.sort().join(', ')}.`);
}
function noAuthority(value, path = 'request', seen = new Set()) {
  if (value === null || typeof value !== 'object') return;
  if (seen.has(value)) throw new ValidationFailureError(`${path} must not contain circular values.`);
  seen.add(value);
  for (const [key, child] of Object.entries(value)) {
    if (AUTHORITY.has(key.replaceAll('_', '').replaceAll('-', '').toLowerCase())) {
      throw new ValidationFailureError(`${path}.${key} cannot supply tenant or account authority.`);
    }
    noAuthority(child, `${path}.${key}`, seen);
  }
  seen.delete(value);
}
function bounded(value, label, { min = 1, max, bytes } = {}) {
  if (typeof value !== 'string' || [...value].length < min || (max !== undefined && [...value].length > max)) {
    throw new ValidationFailureError(`${label} must contain ${min} to ${max ?? 'unlimited'} Unicode scalars.`);
  }
  if (!value.isWellFormed()) throw new ValidationFailureError(`${label} must contain valid Unicode scalars.`);
  if (bytes !== undefined && Buffer.byteLength(value) > bytes) throw new ValidationFailureError(`${label} exceeds ${bytes} UTF-8 bytes.`);
}
function unique(value, label, max, validate) {
  if (!Array.isArray(value) || value.length < 1 || value.length > max) throw new ValidationFailureError(`${label} must contain 1 to ${max} items.`);
  for (let i = 0; i < value.length; i++) {
    if (!isOwnEnumerable(value, i)) throw new ValidationFailureError(`${label} must contain only own enumerable items.`);
    validate(value[i]);
  }
  if (new Set(value).size !== value.length) throw new ValidationFailureError(`${label} must contain unique items.`);
}
function matchesScope(left, right) { return left?.kind === right?.kind && left?.id === right?.id; }
function hasExactFields(value, fields) {
  return plain(value) && Reflect.ownKeys(value).length === fields.length && fields.every((key) => isOwnEnumerable(value, key));
}
function malformedUnlessValid(name, value, label, ErrorType = MalformedResponseError) {
  const validate = schema(name);
  if (!validate(value)) {
    const details = validate.errors?.map(({ instancePath, keyword, schemaPath }) => ({ instancePath, keyword, schemaPath }));
    throw new ErrorType(`${label} violates the frozen AM-01 schema.`, { details });
  }
}

export function validateScope(scope) {
  if (!plain(scope) || !SCOPE_KINDS.includes(scope.kind)) throw new InvalidScopeError('scope.kind must be user, workspace, or project.');
  const keys = scope.kind === 'project' ? ['kind', 'id'] : ['kind'];
  if (!hasExactFields(scope, keys)) throw new InvalidScopeError(`${scope.kind} scope contains invalid fields.`);
  if (scope.kind === 'project' && (typeof scope.id !== 'string' || scope.id.length > 128 || !PROJECT.test(scope.id))) throw new InvalidScopeError('project scope requires a valid project_ id.');
  return scope;
}
export function validateKey(key) {
  if (typeof key !== 'string' || !KEY.test(key)) throw new InvalidKeyError('key must use deterministic lowercase dot, underscore, or hyphen syntax.');
  return key;
}
export function validateKind(kind) {
  if (!MEMORY_KINDS.includes(kind)) throw new InvalidKindError(`kind must be one of: ${MEMORY_KINDS.join(', ')}.`);
  return kind;
}
function validateReadRequest(request, fields, label) {
  object(request, label); noAuthority(request); allowed(request, fields, label);
  for (const field of fields) {
    if (field in request && !isOwnEnumerable(request, field)) throw new ValidationFailureError(`${field} must be an own enumerable property.`);
  }
  if (Object.hasOwn(request, 'limit') && (!Number.isInteger(request.limit) || request.limit < 1 || request.limit > 20)) throw new ValidationFailureError('limit must be an integer between 1 and 20.');
}
export function validateRecallRequest(request) {
  const fields = new Set(['query', 'scope', 'keys', 'kinds', 'limit', 'cursor', 'include_scores', 'include_identity', 'include_query_expansion']);
  validateReadRequest(request, fields, 'recall request');
  bounded(request.query, 'query', { max: 1024 }); validateScope(request.scope);
  if (Object.hasOwn(request, 'keys')) unique(request.keys, 'keys', 20, validateKey);
  if (Object.hasOwn(request, 'kinds')) unique(request.kinds, 'kinds', MEMORY_KINDS.length, validateKind);
  if (Object.hasOwn(request, 'cursor') && (typeof request.cursor !== 'string' || request.cursor.length > 256 || !/^[A-Za-z0-9_-]+$/.test(request.cursor))) {
    throw new ValidationFailureError('cursor must contain 1 to 256 letters, digits, underscores or hyphens.');
  }
  for (const field of ['include_scores', 'include_identity', 'include_query_expansion']) {
    if (Object.hasOwn(request, field) && typeof request[field] !== 'boolean') throw new ValidationFailureError(`${field} must be a boolean.`);
  }
  return request;
}
function commonProposal(request, keys) {
  noAuthority(request); allowed(request, keys, 'proposal request'); validateKey(request.key); validateScope(request.scope);
  if (request.operation === 'create' || request.operation === 'replace') bounded(request.content, 'content', { max: 2000, bytes: 8192 });
  bounded(request.justification, 'justification', { max: 500, bytes: 2048 });
  if (typeof request.idempotency_key !== 'string' || !IDEMPOTENCY.test(request.idempotency_key)) throw new ValidationFailureError('idempotency_key must be a UUID.');
  if (Object.hasOwn(request, 'source_ref')) bounded(request.source_ref, 'source_ref', { max: 256 });
}
export function validateProposalRequest(request) {
  object(request, 'proposal request');
  if (request.operation === 'create') {
    commonProposal(request, new Set(['operation', 'key', 'kind', 'scope', 'content', 'justification', 'idempotency_key', 'source_ref'])); validateKind(request.kind);
  } else if (request.operation === 'replace') {
    commonProposal(request, new Set(['operation', 'memory_id', 'expected_version', 'key', 'scope', 'content', 'justification', 'idempotency_key', 'source_ref']));
    if (typeof request.memory_id !== 'string' || !MEMORY.test(request.memory_id)) throw new ValidationFailureError('replacement requires a valid memory_id.');
    if (!Number.isSafeInteger(request.expected_version) || request.expected_version < 1 || request.expected_version > 9007199254740990) throw new ValidationFailureError('replacement requires a valid expected_version.');
  } else if (request.operation === 'forget' || request.operation === 'revoke') {
    commonProposal(request, new Set(['operation', 'record_id', 'memory_id', 'key', 'scope', 'justification', 'idempotency_key', 'source_ref']));
    if (!NON_WS.test(request.justification)) throw new ValidationFailureError('justification must contain non-whitespace text.');
    if (Object.hasOwn(request, 'record_id') === Object.hasOwn(request, 'memory_id')) {
      throw new ValidationFailureError('Provide exactly one of record_id or memory_id.');
    }
    if (Object.hasOwn(request, 'record_id')) {
      bounded(request.record_id, 'record_id', { max: 256 });
      if (!RECORD_ID.test(request.record_id)) throw new ValidationFailureError('record_id must not contain whitespace.');
    } else if (typeof request.memory_id !== 'string' || !MEMORY.test(request.memory_id)) throw new ValidationFailureError('memory_id must be valid.');
  } else throw new ValidationFailureError('operation must be create, replace, forget or revoke.');
  return request;
}
export function validateProposalStatusRequest(request) {
  object(request, 'proposal status request'); noAuthority(request); allowed(request, new Set(['proposal_id']), 'proposal status request');
  if (typeof request.proposal_id !== 'string' || !PROPOSAL.test(request.proposal_id)) throw new ValidationFailureError('proposal_id must be valid.');
  return request;
}
function frozenRecord(entries) {
  const value = Object.create(null);
  for (const [key, child] of entries) value[key] = child;
  return Object.freeze(value);
}
function frozenList(value) {
  const copy = [];
  for (let index = 0; index < value.length; index += 1) copy.push(value[index]);
  return Object.freeze(copy);
}
function scopeDto(scope) {
  return frozenRecord(scope.kind === 'project' ? [['kind', scope.kind], ['id', scope.id]] : [['kind', scope.kind]]);
}
export function toRecallRequestDto(request) {
  validateRecallRequest(request);
  const entries = [['query', request.query], ['scope', scopeDto(request.scope)]];
  if (Object.hasOwn(request, 'keys')) entries.push(['keys', frozenList(request.keys)]);
  if (Object.hasOwn(request, 'kinds')) entries.push(['kinds', frozenList(request.kinds)]);
  for (const field of ['limit', 'cursor', 'include_scores', 'include_identity', 'include_query_expansion']) {
    if (Object.hasOwn(request, field)) entries.push([field, request[field]]);
  }
  return frozenRecord(entries);
}
export function toRecentRequestDto(request) {
  validateReadRequest(request, new Set(['scope', 'types', 'limit']), 'recent request');
  const scope = Object.hasOwn(request, 'scope') ? validateScope(request.scope) : { kind: 'user' };
  const types = Object.hasOwn(request, 'types') ? request.types : RECENT_TYPES;
  unique(types, 'types', RECENT_TYPES.length, (type) => {
    if (!RECENT_TYPES.includes(type)) throw new ValidationFailureError('types must contain only file or memory.');
  });
  return frozenRecord([
    ['scope', scopeDto(scope)],
    ['types', types.length === 2 ? RECENT_TYPES : frozenList(types)],
    ['limit', request.limit ?? 10],
  ]);
}
export function toProposalRequestDto(request) {
  validateProposalRequest(request);
  const entries = [['operation', request.operation], ['key', request.key], ['scope', scopeDto(request.scope)],
    ['justification', request.justification], ['idempotency_key', request.idempotency_key]];
  for (const field of ['kind', 'content', 'memory_id', 'expected_version', 'record_id', 'source_ref']) {
    if (Object.hasOwn(request, field)) entries.push([field, request[field]]);
  }
  return frozenRecord(entries);
}
export function toProposalStatusRequestDto(request) {
  validateProposalStatusRequest(request);
  return frozenRecord([['proposal_id', request.proposal_id]]);
}
export function validateRecallOptions(value, request) {
  if ('next_cursor' in value && (!isOwnEnumerable(value, 'next_cursor') || value.next_cursor === undefined)) {
    throw new MalformedResponseError('Recall response requires an own, enumerable, defined next_cursor when present.');
  }
  if (request && isOwnEnumerable(request, 'include_query_expansion') && request.include_query_expansion === true) {
    const expansion = isOwnEnumerable(value, 'query_expansion') ? value.query_expansion : undefined;
    const fields = ['original_query', 'normalized_terms', 'match_mode'];
    if (!hasExactFields(expansion, fields) || expansion.original_query !== request.query) {
      throw new MalformedResponseError('Recall response requires query_expansion matching the original query.');
    }
    if (new Set(expansion.normalized_terms).size !== expansion.normalized_terms.length) {
      throw new MalformedResponseError('Recall response requires unique normalized_terms.');
    }
  } else if ('query_expansion' in value) {
    throw new MalformedResponseError('Recall response includes unrequested query_expansion.');
  }
  if (!request) return;
  const { results } = value;
  if (results.length > (request.limit ?? 3)) throw new MalformedResponseError('Recall response exceeds the requested limit.');
  const includeIdentity = Object.hasOwn(request, 'include_identity') && request.include_identity === true;
  for (const result of results) {
    if (request.include_scores === true) {
      if (!Object.hasOwn(result, 'score') || !Number.isFinite(result.score) || result.score < 0) throw new MalformedResponseError('Recall result requires a finite non-negative score.');
    } else if ('score' in result) {
      throw new MalformedResponseError('Recall result includes an unrequested score.');
    }
    if (!includeIdentity && 'memory_id' in result) {
      throw new MalformedResponseError('Recall result includes an unrequested memory_id.');
    }
  }
}
export function validateRecallResponse(value, request) {
  malformedUnlessValid('recall-response', value, 'recall response');
  if (request && !matchesScope(value.scope, request.scope)) throw new MalformedResponseError('Recall response scope does not match the request.');
  validateRecallOptions(value, request);
  for (const memory of value.results) {
    if (!request && 'memory_id' in memory) throw new MalformedResponseError('Recall result includes an unrequested memory_id.');
    const receipt = memory.receipt;
    if (!matchesScope(value.scope, memory.scope) || memory.id !== receipt.memory_id || memory.version !== receipt.memory_version
      || (memory.memory_id !== undefined && memory.memory_id !== memory.id)
      || memory.key !== receipt.key || memory.kind !== receipt.kind || !matchesScope(memory.scope, receipt.scope) || memory.status !== receipt.lifecycle) {
      throw new MalformedResponseError('recall response violates scope or receipt integrity.');
    }
  }
  return value;
}
export function validateRecentResponse(value, request = {}) {
  malformedUnlessValid('recent-response', value, 'recent response');
  const { scope, types, limit } = toRecentRequestDto(request);
  const { required, properties } = schema('recent-response').schema;
  const scopeKeys = Object.keys(scope);
  if (!hasExactFields(value, required) || !hasExactFields(value.scope, scopeKeys) || !matchesScope(value.scope, scope)
    || value.types.length !== types.length || types.some((type, i) => !isOwnEnumerable(value.types, i) || value.types[i] !== type)
    || value.items.length > limit) {
    throw new MalformedResponseError('Recent response does not match the requested scope, types or limit.');
  }
  for (const [i, item] of value.items.entries()) {
    const variant = properties.items.items.oneOf.find((branch) => branch.properties.type.const === item.type);
    if (!isOwnEnumerable(value.items, i) || !hasExactFields(item, variant.required) || !hasExactFields(item.scope, scopeKeys)
      || !value.types.includes(item.type) || !matchesScope(item.scope, scope) || !item.snippet.isWellFormed()) {
      throw new MalformedResponseError('Recent item has an invalid type, scope or snippet.');
    }
  }
  return value;
}
export function validateProposalResponse(value, request) {
  malformedUnlessValid('proposal-status', value, 'proposal response', ProposalContractIncompatibilityError);
  if (value.status === 'approved' && (value.operation === 'create'
    ? value.result.memory_version !== 1
    : value.result.memory_id !== value.requested.memory_id || !isExpectedVersionSuccessor(value.requested.expected_version, value.result.memory_version))) {
    throw new MalformedResponseError('proposal response violates approved version semantics.');
  }
  if (request?.proposal_id && value.id !== request.proposal_id) throw new MalformedResponseError('Proposal response id does not match the request.');
  if (request?.operation) {
    const requested = value.requested;
    const mismatch = value.operation !== request.operation || requested.key !== request.key || !matchesScope(requested.scope, request.scope)
      || (request.operation === 'create' && requested.kind !== request.kind)
      || (request.memory_id !== undefined && requested.memory_id !== request.memory_id)
      || (request.operation === 'replace' && requested.expected_version !== request.expected_version);
    if (mismatch) throw new MalformedResponseError('Proposal response does not match the submitted proposal.');
  }
  return value;
}
export function validateErrorResponse(value) { malformedUnlessValid('error', value, 'error response'); return value; }
