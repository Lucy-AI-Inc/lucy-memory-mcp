# Quickstart

This guide connects an MCP host to Lucy Memory MCP from a source checkout.

## 1. Install

```bash
git clone https://github.com/Lucy-AI-Inc/lucy-memory-mcp.git
cd lucy-memory-mcp
npm ci --ignore-scripts
npm run test:mcp
```

You need Node.js `>=20 <25` and a credential for the Lucy API.

Run `node src/mcp/bin.mjs --version` to verify the checkout's package version or `node src/mcp/bin.mjs --help` to see install and uninstall commands. Neither starts the server.

## 2. Configure the host

```json
{
  "mcpServers": {
    "lucy": {
      "command": "node",
      "args": ["/absolute/path/to/lucy-memory-mcp/src/mcp/bin.mjs"],
      "env": {
        "LUCY_MEMORY_TOKEN": "<inject securely>",
        "LUCY_MEMORY_PERMISSIONS": "memory:read,memory:propose",
        "LUCY_MEMORY_BASE_URL": "https://www.trylucy.ai"
      }
    }
  }
}
```

Use the host's secret store or protected environment for the token. Never commit a real value. See [Client setup](clients.md) for host-specific templates.

## 3. Install the memory-first behavior

Connecting MCP exposes tools; it does not guarantee that the host will use them proactively. Install or surface the canonical [Lucy memory-first skill](../.github/skills/lucy-memory-first/SKILL.md) using the adapter for your host:

- **GitHub Copilot:** persist the exact packaged skill bytes in the repository:

  ```js
  import { installCopilotRepositorySkill } from '@trylucy/agent-memory/onboarding';

  installCopilotRepositorySkill(process.cwd());
  ```

  The helper writes `.github/skills/lucy-memory-first/SKILL.md` beneath the repository root and is safe to rerun after package updates.
- **Hermes:** the MCP server surfaces the canonical skill through its MCP `instructions`; also add the same file through Hermes' supported skill mechanism when proactive behavior must not depend on MCP-instruction support.
- **Instruction-only hosts:** copy the canonical skill body into the host's persistent project instructions.

Do not maintain a host-specific rewrite. Every Lucy tool description also includes guidance derived from the canonical skill for clients that ignore initialization instructions. After installing or updating either layer, fully quit and relaunch the host application. Opening a new conversation in the existing process is not sufficient. See [Client setup](clients.md#memory-first-behavior-adapters) for exact adapters.

## 4. Verify MCP connectivity

Cold-restart the host process and confirm `tools/list` returns exactly four tools:

- `memory_recall`
- `memory_list_recent`
- `memory_propose`
- `memory_proposal_status`

In hosts with prompt support, `prompts/list` should also list [`reconcile`](reconcile.md). `prompts/get` returns read-only audit instructions without calling the Lucy API. Run a safe `memory_recall` to verify connectivity. An empty result is successful.

## 5. Verify memory-first behavior

Confirm the host has loaded the canonical skill independently of MCP discovery. Ask it when Lucy should be recalled and verify its answer reflects selective recall, human-governed proposals, and the rule that pending proposals are not saved memory.

These are two separate setup checks: **MCP connected** and **memory-first behavior installed**. Passing one does not imply the other.

## 6. Recall approved memory

Call `memory_recall`:

```json
{
  "query": "indentation",
  "scope": { "kind": "project", "id": "project_abc" },
  "keys": ["style.indentation"],
  "limit": 3
}
```

Surface `notices` on every page, including pending conflicts. For the next page, pass `next_cursor` as `cursor` and keep the rest of the request unchanged. See [recall options](tool-reference.md#memory_recall) for `include_identity` and `include_query_expansion`.

To browse recent updates without a search query, call `memory_list_recent` with `{}` for up to 10 files and memories in user scope, or `{ "types": ["memory"], "limit": 3 }` for up to three memories.

## 7. Propose memory

Call `memory_propose` with durable, non-sensitive information:

```json
{
  "operation": "create",
  "key": "style.indentation",
  "kind": "decision",
  "scope": { "kind": "project", "id": "project_abc" },
  "content": "Use tabs for indentation.",
  "justification": "The project owner approved the decision.",
  "source_ref": "conversation:style-review",
  "idempotency_key": "123e4567-e89b-42d3-a456-426614174001"
}
```

A `pending` response is not saved memory. Lucy must approve the proposal through human review or Auto Memory before normal recall can return it.

## 8. Check status

Pass the returned `id` as `proposal_id` to `memory_proposal_status`. Limit attempts, use bounded backoff and stop at `approved`, `rejected`, `expired`, or `superseded`; status calls can consume credits.

If either `memory_propose` or `memory_proposal_status` returns `has_conflict: true`, show `conflict_summary` and `conflict.candidates`. Ask the user to resolve the conflict in Lucy rather than resubmitting.

## 9. Check removal support without changing data

Inspect the host's `tools/list` response without submitting a proposal:

1. Verify that Lucy exposes exactly four tools: `memory_recall`, `memory_list_recent`, `memory_propose`, and `memory_proposal_status`.
2. In `memory_propose`'s `inputSchema`, check `properties.operation` across the `oneOf` branches for all four operations: `create`, `replace`, `forget`, and `revoke`. The last two share an `enum` branch added in v0.2.0.

If `forget` or `revoke` is missing, check the version of the package or checkout the host actually launches. Update it to `0.2.0` or newer, cold-restart the host (fully quit and relaunch it), then refresh its tool list.

[Review the examples](tool-reference.md#forget-and-revoke) before sending a request. Auto Memory can apply a removal immediately, so use a disposable test record for any live check.

Read [Concepts](concepts.md), [Tool reference](tool-reference.md), and [Security](security.md) before production use.
