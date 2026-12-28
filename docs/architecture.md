# Architecture and trust boundaries

Lucy Memory MCP is a stateless MCP server that connects your host to the Lucy API.

```text
MCP host
  -> Lucy Memory MCP over stdio or Streamable HTTP
  -> AgentMemoryClient
  -> HTTPS transport
  -> the Lucy API
```

## Components

### MCP server

The server:

- exposes exactly four tools: `memory_recall`, `memory_list_recent`, `memory_propose`, and `memory_proposal_status`
- lists the [`reconcile` prompt](reconcile.md) via `prompts/list` and returns read-only audit instructions via `prompts/get` without calling the Lucy API
- validates tool input and output against the package schemas
- maps client failures to bounded, safe MCP errors
- keeps stdout reserved for MCP protocol frames

The stdio runtime supports MCP `2026-07-28` and compatibility with `2025-11-25`. Both protocol versions advertise `tools` and `prompts` with the same four tools and one prompt.

For Streamable HTTP, send MCP requests to `POST /mcp`. See [HTTP transport](http-api.md).

### Client

`AgentMemoryClient`:

- checks the configured `memory:read` and `memory:propose` permissions
- accepts canonical JSON request strings
- enforces request, response, and timeout limits
- validates transport metadata and Lucy responses
- returns typed errors

### HTTP transport

The built-in transport:

- uses bearer authentication over HTTPS
- sends `Idempotency-Key` for proposals
- applies bounded retries only to proposal requests
- honors valid `Retry-After` values
- streams responses with a size limit

Read-only requests are not automatically retried after ambiguous HTTP failures.

### The Lucy API

The Lucy API determines which memories the credential can access. The client never sends a tenant or account ID.

Lucy tracks proposal states (`pending`, `approved`, `rejected`, `expired`, `superseded`) separately from memory states (`active`, `superseded`, `revoked`, `forgotten`).

A pending proposal leaves active recall unchanged. Approval makes a new memory `active` on `create` or activates the new version and supersedes the prior one on `replace`. Approval of `forget` or `revoke` moves the target to `forgotten` or `revoked`, respectively, removing it from active recall while preserving audit history.

## Trust boundaries

### Credential

For stdio, the host supplies `LUCY_MEMORY_TOKEN` or the installer configures secure storage. Tool arguments cannot replace the credential or select a tenant.

### Permissions

The runtime accepts only `memory:read` and `memory:propose`. Missing permissions fail before the transport sends a request.

### Durable writes

The MCP server submits `create`, `replace`, `forget`, and `revoke` requests through `memory_propose`. Only Lucy applies the server-side approval policy. By default, a human reviews each request in Lucy. If a user or administrator enables Auto Memory, Lucy may approve requests immediately, including `forget` and `revoke` removals.

Neither the agent nor the MCP server can approve requests, bypass review, erase audit history, or restore records.

### Local state

The package is stateless between processes. Hosts may retain proposal identifiers and temporary session state, but local state does not become canonical Lucy memory.

## Failure behavior

| Failure | Result |
|---|---|
| Missing or invalid configuration | Startup fails with a bounded lifecycle error |
| Missing permission | Authorization failure before transport |
| Timeout or unavailable service | Typed failure; no local durable fallback |
| Malformed or oversized response | Rejected before the caller receives it |
| Unsupported MCP tool | The host must reject it as outside the advertised tool surface |
| Token in an upstream message | Replaced by a safe normalized error |
| Pending proposal | Returned as pending, never as saved |
