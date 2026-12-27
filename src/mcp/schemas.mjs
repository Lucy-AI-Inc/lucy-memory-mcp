import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const BASE = 'https://schemas.trylucy.ai/agent-memory/v1/';
const SCHEMA_DIRECTORY = fileURLToPath(new URL('../../schemas/v1/', import.meta.url));
const CANONICAL_RECALL_OUTPUT = JSON.parse(readFileSync(new URL('../../schemas/canonical-recall/response.schema.json', import.meta.url), 'utf8'));
const documents = new Map();
for (const name of readdirSync(SCHEMA_DIRECTORY).filter((value) => value.endsWith('.schema.json')).sort()) {
  const document = JSON.parse(readFileSync(new URL(`../../schemas/v1/${name}`, import.meta.url), 'utf8'));
  if (document.$id !== `${BASE}${name}`) throw new Error(`Frozen schema identity mismatch: ${name}`);
  documents.set(name.replace('.schema.json', ''), document);
}

function referenceTarget(reference, currentName) {
  if (reference.startsWith('#')) return currentName;
  if (!reference.startsWith(BASE)) throw new Error(`External frozen schema reference is not allowed: ${reference}`);
  const relative = reference.slice(BASE.length);
  const hash = relative.indexOf('#');
  return (hash < 0 ? relative : relative.slice(0, hash)).replace('.schema.json', '');
}
function rewriteReference(reference, currentName) {
  if (reference.startsWith('#')) return `#/$defs/${currentName}${reference.slice(1)}`;
  const target = referenceTarget(reference, currentName);
  if (!documents.has(target)) throw new Error(`Frozen schema reference not found: ${reference}`);
  const hash = reference.indexOf('#');
  return `#/$defs/${target}${hash < 0 ? '' : reference.slice(hash + 1)}`;
}
function transform(value, currentName) {
  if (Array.isArray(value)) return value.map((item) => transform(item, currentName));
  if (!value || typeof value !== 'object') return value;
  const output = {};
  for (const [key, child] of Object.entries(value)) {
    if (key === '$id' || key === '$schema') continue;
    output[key] = key === '$ref' ? rewriteReference(child, currentName) : transform(child, currentName);
  }
  return output;
}
function collectReferences(value, currentName, found) {
  if (Array.isArray(value)) { for (const item of value) collectReferences(item, currentName, found); return; }
  if (!value || typeof value !== 'object') return;
  for (const [key, child] of Object.entries(value)) {
    if (key === '$ref') {
      const target = referenceTarget(child, currentName);
      if (!found.has(target)) {
        found.add(target);
        collectReferences(documents.get(target), target, found);
      }
    } else collectReferences(child, currentName, found);
  }
}
function definitionsFor(rootNames) {
  const names = new Set();
  for (const name of rootNames) collectReferences(documents.get(name), name, names);
  return Object.fromEntries([...names].sort().map((name) => [name, transform(documents.get(name), name)]));
}
function bundled(name) {
  return { ...transform(documents.get(name), name), $defs: definitionsFor([name]) };
}
function publishScope(value) {
  if (Array.isArray(value)) return value.map(publishScope);
  if (!value || typeof value !== 'object') return value;
  if (value.$ref === '#/$defs/common/$defs/scope') {
    const scope = structuredClone(documents.get('common').$defs.scope);
    for (const key of ['default', 'description', 'examples', 'title']) {
      if (Object.hasOwn(value, key)) scope[key] = value[key];
    }
    return scope;
  }
  return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, publishScope(child)]));
}
function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

const proposalNames = ['create-proposal-request', 'replace-proposal-request', 'forget-revoke-proposal-request'];
const proposalBranch = (name) => {
  const schema = transform(documents.get(name), name);
  delete schema.$defs;
  return schema;
};
export const MCP_SCHEMAS = deepFreeze({
  recallInput: publishScope(bundled('recall-request')),
  recentInput: publishScope(transform(documents.get('recent-request'), 'recent-request')),
  proposalInput: publishScope({
    title: 'Lucy memory proposal request',
    description: 'Choose one operation to propose creating, replacing, forgetting, or revoking a memory. Supply only the fields for that operation.',
    type: 'object',
    oneOf: proposalNames.map(proposalBranch),
    $defs: definitionsFor(proposalNames),
  }),
  proposalStatusInput: {
    title: 'Lucy memory proposal status request',
    description: 'Look up one proposal by the id returned by memory_propose to verify approval and application.',
    type: 'object',
    additionalProperties: false,
    required: ['proposal_id'],
    properties: {
      proposal_id: {
        ...documents.get('common').$defs.proposalId,
        description: 'Pass the proposal id from memory_propose, not a memory_id or record_id.',
        examples: ['proposal_456'],
      },
    },
  },
  recallOutput: bundled('recall-response'),
  recentOutput: publishScope(transform(documents.get('recent-response'), 'recent-response')),
  canonicalRecallOutput: CANONICAL_RECALL_OUTPUT,
  proposalOutput: bundled('proposal-status'),
});

export function containsExternalSchemaReference(value) {
  if (Array.isArray(value)) return value.some(containsExternalSchemaReference);
  if (!value || typeof value !== 'object') return false;
  return Object.entries(value).some(([key, child]) => (key === '$ref' && !String(child).startsWith('#')) || containsExternalSchemaReference(child));
}
