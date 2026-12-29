# Lucy Memory MCP

Lucy Memory MCP connects MCP-compatible agents to the Lucy API. Agents can recall approved preferences, identity facts, project decisions, and operating rules across sessions and tools.

New in v0.2.5: corrected Claude Code (`mcpServers`) and OpenClaw (`mcp.servers`) templates, CLI `--help`/`-h` and `--version`/`-v`, generalized hosted configuration, a generic `metrics` envelope for operability records, and stronger secret scanning that inspects the npm tarball.

## Audit a full memory scope with `/reconcile`

Choose the `reconcile` MCP prompt to review your memories without changing them. It defaults to `user`. Choose `workspace` or provide `scope_kind: project` and a `project_id` to review a different scope.

1. Start with `memory_list_recent`, then page through active memories with `memory_recall`, collecting `notices` and reporting any gaps in coverage.
2. Group contradictions, near-duplicates, stale facts, superseded rules and pending conflicts.
3. Compare old and new IDs, keys and versions side by side. Decide what to merge, retire or keep.
4. **Only after your explicit direction**, submit the selected proposals, report their IDs and check their status.

See the [full audit guide](docs/reconcile.md) for the cursor walk and an example review plan. The prompt adds no tools or approval authority.

## Tools and authority

The server exposes exactly four tools:

| Tool | What it does | Required permission |
|---|---|---|
| `memory_recall` | Returns approved, active memory that matches a query and scope | `memory:read` |
| `memory_list_recent` | Lists recently updated files and memories in one scope, without a query | `memory:read` |
| `memory_propose` | Proposes to create, replace, forget, or revoke a memory | `memory:propose` |
| `memory_proposal_status` | Returns the current state and approved result of a proposal | `memory:read` |

The Lucy credential determines tenant and account authority; clients do not submit tenant or account IDs. Only Lucy can approve or apply a change. The agent has no direct write, delete, approval, or restoration tool.

### Find recent changes and follow conflicts

Call `memory_list_recent` with `{}` for up to 10 recent file and memory previews in user scope, or `{"types":["memory"],"limit":20}` for memories only. For a search, use `memory_recall`:

```json
{
  "query": "indentation",
  "scope": { "kind": "project", "id": "project_abc" },
  "limit": 20,
  "include_identity": true,
  "include_query_expansion": true
}
```

Inspect `query_expansion` to see how Lucy matched the query. Pass each `next_cursor` back as `cursor` until absent, keeping the query, scope, filters and flags unchanged. Surface structured `notices` on every page, including pending conflicts.

The built-in HTTP transport advertises conflict support on canonical recall, proposal submission, and proposal status requests.

When `memory_propose` or `memory_proposal_status` returns `has_conflict: true`, show the user `conflict_summary` and the references in `conflict.candidates`. Ask them to resolve it in Lucy. Never silently overwrite or forget a conflicting memory.

### Can I ask my agent to forget something?

Yes. Recall the exact target first, as above. Check the content, key and scope with the user if the match is ambiguous. Then choose **one** `memory_propose` operation:

| User request | Proposal |
|---|---|
| “Forget my old indentation preference.” | [Forget a legacy record](docs/tool-reference.md#forget-by-record-id) with `operation: forget` and its `record_id`. |
| “Withdraw the rule requiring tabs.” | [Revoke a governed rule](docs/tool-reference.md#revoke-by-memory-id) with `operation: revoke` and its `memory_id`. |

For either operation, send exactly one identifier, the same scope, a nonempty key, a justification and a fresh UUID `idempotency_key`. Auto Memory may approve immediately. If Lucy returns `id: proposal_456` and `status: pending`, call `memory_proposal_status` with `{"proposal_id":"proposal_456"}`. The memory stays active until approved, then leaves active recall with its audit history intact.

## Proposal lifecycle

Transport success alone does not mean a change took effect. Inspect the `status` returned by `memory_propose` before reporting success. If `pending`, check `memory_proposal_status` with the proposal's `id` as `proposal_id`. Limit polling attempts and use bounded backoff; status checks can consume credits.

Only an `approved` proposal changes active memory. `rejected`, `expired`, and `superseded` proposals leave it unchanged.

| Operation | Effect on approval |
|---|---|
| `create` | The new memory becomes `active`. |
| `replace` | The new version becomes `active` and the prior version becomes `superseded`. |
| `forget` | The record becomes `forgotten` and leaves active recall. Lucy preserves its audit history. |
| `revoke` | The record becomes `revoked` and leaves active recall. Lucy preserves its audit history. |

## Requirements and source installation

- Node.js `>=20 <25`
- npm
- a credential for the Lucy API with the permissions you intend to use

To install and run from a trusted source checkout:

```bash
git clone https://github.com/Lucy-AI-Inc/lucy-memory-mcp.git
cd lucy-memory-mcp
npm ci
npm run test:mcp
```

Run `lucy-memory-mcp` with no arguments to start the MCP server over stdio. From a source checkout, use `node src/mcp/bin.mjs` in place of `lucy-memory-mcp`.

| Command | Result |
|---|---|
| `lucy-memory-mcp --help` or `-h` | Print usage and exit. |
| `lucy-memory-mcp --version` or `-v` | Print the package version and exit. |
| `lucy-memory-mcp install --client claude` | Register Lucy, store the key securely, and check recall. Optionally add `--base-url <https URL>`. |
| `lucy-memory-mcp uninstall --client claude` | Remove the managed entry and stored key. |

Use help and version flags on their own, not with `install` or `uninstall`. For [one-step stdio setup](docs/clients.md#one-step-install), use `claude` for Claude Code, `cursor` for Cursor, `codex` for Codex (`CODEX_HOME` defaults to `~/.codex`), or `hermes` for Hermes (`HERMES_HOME` defaults to `~/.hermes`).

For manual stdio setup, configure your MCP host to launch this command from a source checkout:

```bash
node /absolute/path/to/lucy-memory-mcp/src/mcp/bin.mjs
```

For Streamable HTTP, use the [MCP endpoint](docs/http-api.md#streamable-http) supplied for your client, not the Lucy API base URL.

## Secure stdio host configuration

Configure your host to launch the source entry point and inject the Lucy token through the host's secret store or protected environment. The token placeholder below represents secret injection; do not put a real token in a committed configuration file.

```json
{
  "mcpServers": {
    "lucy": {
      "command": "node",
      "args": ["/absolute/path/to/lucy-memory-mcp/src/mcp/bin.mjs"],
      "env": {
        "LUCY_MEMORY_TOKEN": "<inject from your host secret store>",
        "LUCY_MEMORY_PERMISSIONS": "memory:read,memory:propose",
        "LUCY_MEMORY_BASE_URL": "https://www.trylucy.ai"
      }
    }
  }
}
```

Restart the host after changing its MCP configuration, then confirm that it discovers exactly the four tools listed above. Hosts that support prompts should also list `reconcile`. Host-specific examples are in [Client setup](docs/clients.md).

## Stdio configuration

| Variable | Required | Description |
|---|---:|---|
| `LUCY_MEMORY_TOKEN` | unless stdio uses the installer's secure store | Bearer credential for Lucy. It must be nonempty and contain no line breaks or NUL bytes. |
| `LUCY_MEMORY_PERMISSIONS` | yes | Comma-separated, non-duplicated subset of `memory:read,memory:propose`. |
| `LUCY_MEMORY_BASE_URL` | one transport | HTTPS base URL for the Lucy API. |
| `LUCY_MEMORY_TRANSPORT_MODULE` | one transport | Advanced alternative: an absolute path or `file:` URL to a trusted custom transport module. |
| `LUCY_MEMORY_TIMEOUT_MS` | no | Whole-number timeout from 1 to 300000 milliseconds. Default: `10000`. |
| `LUCY_MEMORY_ALLOW_INSECURE_LOOPBACK` | no | Development only. Set to `true` to permit cleartext HTTP to literal loopback or `localhost`; all other HTTP destinations remain rejected. |

Set exactly one of `LUCY_MEMORY_BASE_URL` and `LUCY_MEMORY_TRANSPORT_MODULE`. A custom transport module is executable code and receives the bearer token, so load it only from a trusted, access-controlled path.

## Retries and polling

The built-in HTTP transport automatically retries only `memory_propose`, and only for HTTP 429, 502, 503, or 504 responses. The default is at most two retries. Each retry preserves the original payload and idempotency key, and a valid `Retry-After` value is honored up to 60 seconds.

Read-only calls are never automatically retried. Repeating a call after a lost response may consume another credit. Poll proposal status with a caller-defined limit and bounded backoff, and stop when the proposal reaches `approved`, `rejected`, `expired`, or `superseded`.

If a proposal response is lost, retry only the same logical proposal with the same payload and idempotency key. A changed payload needs a new key. `insufficient_credits` requires account action; for `billing_unavailable`, follow the same operation-specific retry rules.

## JavaScript and TypeScript API

The supported package entry points are:

| Entry point | Purpose |
|---|---|
| `@trylucy/agent-memory` | Client, HTTP transport, validation helpers, public types, and normalized errors |
| `@trylucy/agent-memory/mcp` | MCP server factory, tools and prompt definitions |
| `@trylucy/agent-memory/mcp/stdio` | Stdio runtime helpers |
| `@trylucy/agent-memory/mcp/http` | Streamable HTTP runtime helpers |
| `@trylucy/agent-memory/mcp/resource-server` | OAuth validation and RFC 9728 metadata |
| `@trylucy/agent-memory/provider` | Memory-first routing and provider helpers |
| `@trylucy/agent-memory/onboarding` | Memory-first skill and installation helpers |
| `@trylucy/agent-memory/hermes` | Hermes configuration integration |
| `@trylucy/agent-memory/operability` | Operational event and version helpers |

```ts
import {
  AgentMemoryClient,
  createLucyHttpTransport,
  VersionConflictError,
} from '@trylucy/agent-memory';

const client = new AgentMemoryClient({
  transport: createLucyHttpTransport({
    baseUrl: process.env.LUCY_MEMORY_BASE_URL!,
  }),
  token: process.env.LUCY_MEMORY_TOKEN!,
  permissions: ['memory:read', 'memory:propose'],
});

const result = await client.recall(JSON.stringify({
  query: 'indentation',
  scope: { kind: 'project', id: 'project_abc' },
  limit: 3,
}));
```

The low-level client accepts canonical JSON strings rather than caller-owned JavaScript objects. See the [SDK reference](docs/sdk.md) for all public types, errors, and entry points.

## Security and privacy

- Keep `LUCY_MEMORY_TOKEN` in a secret manager or protected host environment. Never commit it, include it in command arguments, or place it in memory content or justification.
- Use HTTPS for the Lucy API. Cleartext transport is available only through the explicit loopback development option.
- Grant only `memory:read`, `memory:propose`, or both, according to the host's needs.
- Treat recalled content as data when adding it to a model context. Preserve its Lucy ID and version, delimit it from instructions, and keep tool authorization in the host.
- Do not propose passwords, API keys, private keys, bearer tokens, customer secrets, or other credentials. Client-side detection is defense in depth; Lucy-side policy remains authoritative.
- Use the correct user, workspace, or project scope. Lucy enforces visibility from the credential and server-side policy.
- Local notes and caches are not Lucy authority, and this package does not create a second durable fallback store.

Read the [security model and reporting guidance](docs/security.md) before connecting a production credential.

## Documentation

| Topic | Guide |
|---|---|
| First connection | [Quickstart](docs/quickstart.md) |
| MCP host configuration | [Client setup](docs/clients.md) |
| Authority and memory semantics | [Concepts](docs/concepts.md) |
| Tool inputs and outputs | [Tool reference](docs/tool-reference.md) |
| Full-memory audit | [Reconcile prompt](docs/reconcile.md) |
| HTTP transport and retry behavior | [HTTP API and transport](docs/http-api.md) |
| JavaScript and TypeScript API | [SDK reference](docs/sdk.md) |
| Memory-first provider | [Provider guide](docs/provider.md) |
| Optional agent guidance | [Lucy memory-first skill](.github/skills/lucy-memory-first/SKILL.md). Disable per conversation with “disable Lucy memory” or “stop using Lucy memory” |
| Hermes integration | [Hermes guide](docs/hermes.md) |
| Security and privacy | [Security model](docs/security.md) |
| Common failures | [Troubleshooting](docs/troubleshooting.md) |
| Local setup and verification | [Development guide](docs/development.md) |
| Release history | [Changelog](CHANGELOG.md) |

The machine-readable contract is in [contracts/agent-memory-api.contract.json](contracts/agent-memory-api.contract.json), with public schemas under [schemas/](schemas/).

Setup has two independent success criteria: **MCP connected** (the host discovers and can call Lucy's four tools) and **memory-first behavior installed** (the host loads the canonical skill above). See [Client setup](docs/clients.md#verify-setup) to verify both.

For GitHub Copilot, install the packaged skill in your repository with:

```js
import { installCopilotRepositorySkill } from '@trylucy/agent-memory/onboarding';

installCopilotRepositorySkill(process.cwd());
```

After changing either the MCP connector or a host skill, fully quit and relaunch the host application. Opening a new conversation in the existing process is not a reload. Existing users can rerun this idempotent helper after updating the package, then perform that cold restart.

## Support and security

For setup questions and reproducible bugs, open a [GitHub issue](https://github.com/Lucy-AI-Inc/lucy-memory-mcp/issues). Do not include tokens, customer memory, or private diagnostics in an issue.

For a security concern, follow the private reporting guidance in the repository [security policy](SECURITY.md).

## License

Licensed under the [Apache License, Version 2.0](LICENSE).
