# Troubleshooting

## Server does not start

Check:

- Node.js is `>=20 <25`;
- dependencies were installed with `npm ci`;
- stdin and stdout are available to the MCP host;
- nothing writes logs or banners to stdout;
- the host uses an absolute source entry-point path.

## `CONFIGURATION_ERROR`

Verify:

- `LUCY_MEMORY_TOKEN` is nonempty and contains no line break or NUL, unless using the installer's secure store;
- permissions contain only `memory:read` and/or `memory:propose`, without duplicates;
- timeout is an integer from 1 to 300000;
- exactly one of `LUCY_MEMORY_BASE_URL` and `LUCY_MEMORY_TRANSPORT_MODULE` is set;
- the base URL is HTTPS unless explicit loopback development mode is enabled;
- a custom transport path is absolute or a `file:` URL.

If you use the secure store, unset `LUCY_MEMORY_TOKEN` in the host environment. Even an empty value prevents the stored credential lookup.

## Authentication or authorization failure

Confirm the credential is valid for the Lucy API, has not been revoked, and includes the permission required by the operation. Do not print the credential while debugging.

## `invalid_scope`

`scope` must be an object, never a string. Use `{ "kind": "user" }`, `{ "kind": "workspace" }`, or `{ "kind": "project", "id": "project_abc" }`.

A minimal valid recall is `{ "query": "indentation", "scope": { "kind": "user" } }`.

## Empty recall

Empty results are not an error and do not establish that memory is absent. Start with concise literal, distinctive substrings; try spelling and spacing variants; use known keys, kinds, and scopes when available; then broaden or narrow the query and filters iteratively.

Check that:

- memory was approved and remains active;
- the scope and authorized project ID match;
- key and kind filters are not too narrow;
- the query describes durable approved memory.

A successful response with an empty `results` array means zero visible matches. Authentication, authorization, rate-limit, timeout, and service failures are errors instead; diagnose those rather than treating them as empty recall.

Pending, rejected, expired, or superseded proposals and superseded, revoked, or forgotten memories do not appear in `results`. Check `notices` even on an empty page. A pending conflict can appear there.

## Proposal remains pending

Pending means Lucy has not applied the proposal. The MCP server cannot approve it. Limit status checks and use bounded backoff.

If `memory_propose` or `memory_proposal_status` returns `has_conflict: true`, show `conflict_summary` and `conflict.candidates`. Ask the user to resolve it in Lucy. Do not retry the proposal.

## `version_conflict`

The replacement's `expected_version` is stale. [Verify the current target](recovery.md#version-conflict) before submitting a new replacement with a fresh idempotency key.

## Rate limit, timeout, or unavailable service

Honor a bounded retry delay. The built-in transport retries proposals only. Read-only calls can consume credits, so decide explicitly whether an ambiguous call should be repeated.

An MCP `rate_limit` error (429) may include `retry_after` in milliseconds. `admission_unavailable` means the request did not reach the Lucy API. Avoid unbounded retries.

## `malformed_response`

Check the Lucy API base URL and confirm any custom transport returns an integer status, JSON-compatible body, correct byte length, and bounded response. The client rejects oversized or schema-invalid responses.

## Host discovers the wrong tools or prompts

`tools/list` returns exactly `memory_recall`, `memory_list_recent`, `memory_propose`, and `memory_proposal_status`. The read-only [`reconcile` prompt](reconcile.md) appears in `prompts/list`, not `tools/list`. If it is missing, check host prompt support, confirm the host launches this checkout, and refresh discovery.

## Hermes installation fails

Confirm Linux `flock` support, absolute paths, a protected profile, a trusted Node runtime, the pinned source commit, and an offline npm cache containing the lockfile dependencies. Remove any raw token from legacy YAML before installation.

## Collect diagnostics safely

Include versions, normalized error codes, HTTP status, bounded request IDs, and exact reproduction steps. Exclude credentials, full environment dumps, private memory, raw upstream responses, and local diagnostic archives.
