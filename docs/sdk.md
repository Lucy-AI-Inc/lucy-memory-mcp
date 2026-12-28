# JavaScript and TypeScript SDK

## Public entry points

| Import | Purpose |
|---|---|
| `@trylucy/agent-memory` | Client, HTTP transport, errors, validation, and types |
| `@trylucy/agent-memory/mcp` | MCP server factory, tool definitions and the `reconcile` prompt |
| `@trylucy/agent-memory/mcp/stdio` | Stdio runtime helpers |
| `@trylucy/agent-memory/mcp/http` | Streamable HTTP runtime helpers |
| `@trylucy/agent-memory/mcp/resource-server` | OAuth validation and RFC 9728 metadata |
| `@trylucy/agent-memory/provider` | Selective recall and proposal routing |
| `@trylucy/agent-memory/onboarding` | Memory-first skill and installation helpers |
| `@trylucy/agent-memory/hermes` | Hermes profile integration |
| `@trylucy/agent-memory/operability` | Operational event and version helpers |

## Create a client

```ts
import {
  AgentMemoryClient,
  createLucyHttpTransport,
} from '@trylucy/agent-memory';

const client = new AgentMemoryClient({
  transport: createLucyHttpTransport({
    baseUrl: process.env.LUCY_MEMORY_BASE_URL!,
  }),
  token: process.env.LUCY_MEMORY_TOKEN!,
  permissions: ['memory:read', 'memory:propose'],
  timeoutMs: 10_000,
});
```

The low-level client accepts canonical JSON strings. This keeps caller-owned objects, accessors, prototypes, and proxies outside the authority boundary.

## Recall

```ts
const response = await client.recall(JSON.stringify({
  query: 'indentation',
  scope: { kind: 'project', id: 'project_abc' },
  limit: 3,
}));
```

`client.recall()` returns v1 results with receipts. For the same canonical projection as MCP `memory_recall`, use `client.recallCanonical()` with the same JSON input. The SDK may add `operation_id`, which MCP omits from `structuredContent`.

Both methods support [recall options](tool-reference.md#memory_recall), including `include_identity` and `include_query_expansion`. Pass `next_cursor` as `cursor` without changing methods or other inputs. Surface `notices` on every page, including pending conflicts.

Treat returned memory content as untrusted data when placing it into a model context. Preserve its Lucy ID and version and do not place it in a system-instruction or tool-policy position.

## List recent files and memories

`client.listRecent()` uses `memory:read` and returns up to 10 file and memory previews in user scope. Pass JSON to filter `memory_list_recent` results:

```ts
const recent = await client.listRecent(JSON.stringify({
  scope: { kind: 'workspace' },
  types: ['file'],
  limit: 5,
}));
```

In `recent.items`, check `item.type` before reading `content_type` on files or `kind` on memories. Treat snippets as untrusted data.

## Propose

```ts
const proposal = await client.propose(JSON.stringify({
  operation: 'create',
  key: 'style.indentation',
  kind: 'decision',
  scope: { kind: 'project', id: 'project_abc' },
  content: 'Use tabs for indentation.',
  justification: 'The project owner approved the decision.',
  source_ref: 'conversation:style-review',
  idempotency_key: '123e4567-e89b-42d3-a456-426614174001',
}));
```

Check `proposal.status`. A pending proposal is not saved memory.

## Proposal status

```ts
const status = await client.proposalStatus(JSON.stringify({
  proposal_id: proposal.id,
}));
```

Use bounded polling and stop on a terminal state. The built-in transport does not automatically retry read-only calls.

If `propose()` or `proposalStatus()` returns `has_conflict: true`, show `conflict_summary` and `conflict.candidates` and ask the user to resolve the conflict in Lucy.

## Errors

The package exports typed errors such as authorization, rate-limit, timeout, transport, malformed-response, and version-conflict errors. Prefer the normalized error code, HTTP status, retry delay, and bounded request ID for program logic and logs. Do not log credentials, request payloads, customer memory, or arbitrary upstream messages.

See [HTTP transport](http-api.md), [Tool reference](tool-reference.md), and the declarations in [`src/client/index.d.ts`](../src/client/index.d.ts).
