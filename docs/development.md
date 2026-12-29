# Local setup and verification

## Prerequisites

- Node.js `>=20 <25`
- npm
- Git

From a trusted [source checkout](quickstart.md#1-install), install the locked dependencies and verify the stdio entry point:

```bash
npm ci --ignore-scripts
npm run test:mcp
```

## Verify the contract

Check the [public contract](../contracts/agent-memory-api.contract.json) and [schemas](../schemas/) before using them in your integration:

```bash
npm run validate
npm run verify:hashes
```

These checks do not verify your credential. Follow [Client setup](clients.md#verify-setup) to confirm that your host discovers `memory_recall`, `memory_list_recent`, `memory_propose`, and `memory_proposal_status` and can call the Lucy API. `prompts/list` should also return the read-only [`reconcile` prompt](reconcile.md).

## Hosted development

When `HOSTED_MCP_ALLOW_INSECURE_LOOPBACK=true` or `HOSTED_MCP_AUTH_MODE=staging-static-bearer`, set `HOSTED_MCP_ENVIRONMENT` to `preview`, `staging`, `development`, or `test`. `NODE_ENV` must not be `production`. Existing non-production and loopback deployments must set `HOSTED_MCP_ENVIRONMENT` explicitly.

## Public package boundaries

Use the [public SDK entry points](sdk.md#public-entry-points). Do not rely on unexported source files from an installed package.

Run `npm run scan:secrets` before pushing or publishing to check the working tree and packed archive. Optionally set `DISCLOSURE_DENYLIST_FILE` to a private UTF-8 file outside the repository, with one restricted term per line. Matching ignores case, blank lines, and lines starting with `#`. Without the file setting, only the restricted-term check is skipped.
