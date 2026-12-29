# Changelog

All notable changes to Lucy Memory MCP are documented here.

## [0.2.5] - 2026-12-28

### Added

- Standalone CLI flags `--help` (`-h`) for usage and `--version` (`-v`) for the package version.
- This changelog and [client setup guidance](docs/clients.md) for the CLI and host templates.

### Changed

- Generalized hosted configuration. Insecure loopback and static bearer authentication now require an explicit non-production environment.
- Operability records now use a generic `metrics` envelope for metric definitions and dimensions. Measurement values remain at the top level.

### Fixed

- Corrected the Claude Code template to place `lucy` under `mcpServers` and the OpenClaw template to place it under `mcp.servers`.

### Security

- Hardened secret and disclosure scanning to inspect the working tree and the packed npm tarball, with optional support for an external deny-list.

## [0.2.4] - 2026-12-28

### Changed

- The HTTP client now advertises support for conflict notices and details on canonical recall, proposal submission, and proposal status requests.

## [0.2.3] - 2026-12-27

### Added

- `memory_list_recent` lists recently updated files and memories without a search query.
- Pending conflict notices on recall and conflict details on proposals and status responses.
- The read-only `reconcile` prompt guides a review of one memory scope.

## [0.2.2] - 2026-12-26

### Added

- Cursor pagination and opt-in query expansion details for `memory_recall`.

## [0.2.1] - 2026-12-26

### Changed

- Clarified MCP tool descriptions and JSON schema metadata, with examples for `forget` and `revoke` proposals.

## [0.2.0] - 2026-12-18

### Added

- `forget` and `revoke` operations through `memory_propose`, subject to approval.
- Optional recall scores and recall limits of up to 20 results.
- One-step install and uninstall commands for Claude Code, Cursor, Codex, and Hermes.
