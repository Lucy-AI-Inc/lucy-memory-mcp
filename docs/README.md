# Lucy Memory MCP documentation

Lucy Memory MCP connects MCP-compatible applications to the Lucy API. Start with the quickstart, then use the reference that matches your integration.

## Get started

1. [Quickstart](quickstart.md)
2. [Client setup](clients.md)
3. [Troubleshooting](troubleshooting.md)

## Understand the model

- [Concepts and lifecycle](concepts.md)
- [Architecture and trust boundaries](architecture.md)
- [MCP tool reference](tool-reference.md)
- [Audit a full memory scope with `/reconcile`](reconcile.md)
- [Proposal recovery](recovery.md)

## Build an integration

- [SDK reference](sdk.md)
- [HTTP transport](http-api.md)
- [Memory-first provider](provider.md)
- [Hermes integration](hermes.md)

## Verify and secure your setup

- [Local setup and verification](development.md)
- [Changelog](../CHANGELOG.md)
- [Security model](security.md)
- [Security reporting policy](../SECURITY.md)

## Contract sources

The prose documentation explains the package, while these tracked artifacts define its exact data contract:

- [Lucy API contract](../contracts/agent-memory-api.contract.json)
- [Agent manifest](../contracts/agent-manifest.json)
- [JSON schemas](../schemas/)
- [Fixtures](../fixtures/)
- [Public TypeScript declarations](../src/client/index.d.ts)

The public MCP surface contains exactly four tools:

- `memory_recall`
- `memory_list_recent`
- `memory_propose`
- `memory_proposal_status`

The tools use two permissions: `memory:read` and `memory:propose`. The server also exposes one prompt, [`reconcile`](reconcile.md), which guides a read-only audit and grants no additional authority.
