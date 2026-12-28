# Concepts and lifecycle

Lucy Memory MCP separates an application's decision to use memory from Lucy's decision to make information durable.

The MCP server validates requests and sends them to the Lucy API.

## Behavior guarantees

- Only an approved proposal changes active memory.
- Normal recall returns approved, active memory.
- Local notes and session state do not become canonical memory.
- The integration does not silently write a second durable copy.
- If the Lucy API is unavailable, the client does not fall back to local storage.

## Public tools and permissions

| Tool | Permission | Purpose |
|---|---|---|
| `memory_recall` | `memory:read` | Recall approved active memory |
| `memory_list_recent` | `memory:read` | Preview recently updated files and memories |
| `memory_propose` | `memory:propose` | Request create, replace, forget, or revoke |
| `memory_proposal_status` | `memory:read` | Read a proposal's current state |

All four changes use `memory_propose`. Lucy controls approval and execution. The MCP server has no approval, deletion, restoration, or administrative tool.

The [`reconcile` prompt](reconcile.md) guides a read-only audit of one scope. It grants no permissions. Wait for explicit human direction before proposing any changes from the audit.

## Memory kinds

| Kind | Use |
|---|---|
| `fact` | Stable identity, background, or factual context |
| `preference` | A durable user preference |
| `decision` | A project or operating decision |
| `rule` | A standing governed rule |
| `context` | Durable background needed to interpret later work |

A memory cannot grant credentials, permissions, tenant access, or a policy exemption.

## Scopes

User scope:

```json
{ "kind": "user" }
```

Workspace scope:

```json
{ "kind": "workspace" }
```

Project scope:

```json
{
  "kind": "project",
  "id": "project_abc"
}
```

The credential determines the caller's tenant and account authority. A project selector is accepted only when Lucy authorizes access to that project.

## Proposal lifecycle

**Proposal states** describe a request. `pending` means it awaits a decision. `approved`, `rejected`, `expired`, and `superseded` are terminal states.

Only Lucy can approve a proposal, never the agent or MCP server. By default, a human reviews it in Lucy. If a user or administrator enables Auto Memory, Lucy may approve even a `forget` or `revoke` request immediately instead of leaving it `pending`. Always check the returned `status`.

## Memory lifecycle

**Memory states** describe a record: `active`, `superseded`, `revoked`, or `forgotten`. Normal recall returns only `active` memory with `consistency: "canonical_active"`.

## Create

Use `create` for a new memory under a key and scope. It includes:

- `operation: "create"`
- `key`
- `kind`
- `scope`
- `content`
- `justification`
- `idempotency_key`

Lucy prevents more than one active memory for the same tenant, scope, and key.

## Replace

Use `replace` to update an existing memory's content. Approval activates the new version under the same identity and supersedes the prior version. The request includes:

- `operation: "replace"`
- `memory_id`
- `expected_version`
- `key` and `scope`
- `content` and `justification`
- `idempotency_key`

The key, kind, and scope cannot change. If `expected_version` is stale, Lucy returns `version_conflict`.

## Forget and revoke

- Use `forget` when the user explicitly asks Lucy to forget a specific memory. On approval, it becomes `forgotten`.
- Use `revoke` when the user withdraws a previously authorized rule or preference. On approval, it becomes `revoked`.

Both operations remove the target from active recall on approval while preserving its audit history. A `pending`, `rejected`, `expired`, or `superseded` proposal does not remove the memory. See the [request examples](tool-reference.md#forget-and-revoke).

## Receipts

The SDK's `client.recall()` returns a version-specific receipt with the memory ID, version, scope, lifecycle, timestamps, and governed provenance. MCP `memory_recall` and `client.recallCanonical()` return `approval_status` and `provenance` instead. Perform a new recall when you need the current active state.

## What remains local

Use local state for session transcripts, drafts, machine paths, procedural instructions, and short-lived work. When local state references Lucy memory, keep its memory ID and version so the provenance remains clear.
