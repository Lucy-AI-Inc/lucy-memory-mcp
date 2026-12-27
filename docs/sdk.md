# JavaScript and TypeScript SDK

## Public entry points

| Import | Purpose |
|---|---|
| `@trylucy/agent-memory` | Client, HTTP transport, errors, validation, and types |
| `@trylucy/agent-memory/mcp` | MCP server factory and tool definitions |
| `@trylucy/agent-memory/mcp/stdio` | Stdio runtime helpers |
| `@trylucy/agent-memory/provider` | Selective recall and proposal routing |
| `@trylucy/agent-memory/hermes` | Hermes profile integration |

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

## Errors

The package exports typed errors such as authorization, rate-limit, timeout, transport, malformed-response, and version-conflict errors. Prefer the normalized error code, HTTP status, retry delay, and bounded request ID for program logic and logs. Do not log credentials, request payloads, customer memory, or arbitrary upstream messages.

See [HTTP transport](http-api.md), [Tool reference](tool-reference.md), and the declarations in [`src/client/index.d.ts`](../src/client/index.d.ts).
