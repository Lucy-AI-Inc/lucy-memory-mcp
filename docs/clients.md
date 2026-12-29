# MCP client setup

Connect your MCP host over stdio or [Streamable HTTP](http-api.md#streamable-http). Either way, the host should discover exactly these tools:

- `memory_recall`
- `memory_list_recent`
- `memory_propose`
- `memory_proposal_status`

The server also exposes one MCP prompt, [`reconcile`](reconcile.md). It guides a read-only audit of one scope and grants no additional authority.

## Before you begin with stdio

You need a trusted checkout, Node.js `>=20 <25`, and a Lucy credential for the permissions you intend to use.

Keep `LUCY_MEMORY_TOKEN` in the host's secret store or protected process environment. Do not commit it to a client configuration file.

## CLI commands

With no arguments, `lucy-memory-mcp` starts the MCP server over stdio. To inspect the CLI without starting the server or configuring credentials, run either flag on its own:

- `lucy-memory-mcp --help` (or `-h`) prints usage and exits.
- `lucy-memory-mcp --version` (or `-v`) prints the package version and exits.

From a source checkout, replace `lucy-memory-mcp` with `node src/mcp/bin.mjs` in any command.

## One-step install

Quit the client, then run `lucy-memory-mcp install --client claude`. Use `claude` for Claude Code, `cursor` for Cursor, `codex` for Codex, or `hermes` for Hermes. Codex uses `~/.codex/config.toml` unless `CODEX_HOME` specifies an absolute config directory. Hermes uses `~/.hermes/config.yaml` unless `HERMES_HOME` specifies an absolute config directory.

Enter your API key at the hidden prompt or pipe it from a secret manager on stdin. Never pass it as an argument. The installer uses macOS Keychain, Linux `secret-tool` or Windows current-user DPAPI. If unavailable, configure stdio manually with `LUCY_MEMORY_TOKEN` in the host environment. At startup, an inherited `LUCY_MEMORY_TOKEN` takes precedence over the stored key.

The installer registers `lucy` in your user config and checks recall without printing memories. To override `https://www.trylucy.ai`, add `--base-url https://your-api.example`. If recall fails, the registration stays in place. Rerun install with the same URL to retry with a new key. To change the URL, uninstall first. Restart the client after installation.

Run `lucy-memory-mcp uninstall --client claude` with the same client name to remove its entry and stored key.

## Source-checkout command

```json
{
  "command": "node",
  "args": ["/absolute/path/to/lucy-memory-mcp/src/mcp/bin.mjs"]
}
```

If the package binary is on the host's `PATH`, use `lucy-memory-mcp` as the command without the source path.

## Generic MCP configuration

```json
{
  "mcpServers": {
    "lucy": {
      "command": "node",
      "args": ["/absolute/path/to/lucy-memory-mcp/src/mcp/bin.mjs"],
      "env": {
        "LUCY_MEMORY_TOKEN": "<inject from your secret store>",
        "LUCY_MEMORY_PERMISSIONS": "memory:read,memory:propose",
        "LUCY_MEMORY_BASE_URL": "https://www.trylucy.ai"
      }
    }
  }
}
```

Use the Lucy API base URL for your credential, not the MCP endpoint. Restart the host after changing its MCP configuration.

## Host templates

Checked-in examples are available for:

- [Generic MCP](../src/clients/generic.mcp.json)
- [Claude Desktop](../src/clients/claude-desktop.json)
- [Claude Code](../src/clients/claude.json): put `lucy` under the top-level `mcpServers` object.
- [Codex](../src/clients/codex.toml)
- [Cursor](../src/clients/cursor.json)
- [VS Code](../src/clients/vscode.json)
- [OpenClaw](../src/clients/openclaw.json): put `lucy` under `mcp.servers` (`servers` inside the top-level `mcp` object).

Merge the Lucy entry into the host's existing configuration. Preserve unrelated servers and settings. Host configuration formats and paths can change between releases, so consult the host's current documentation when an example no longer matches.

## Memory-first behavior adapters

The canonical, vendor-neutral instructions are in [`.github/skills/lucy-memory-first/SKILL.md`](../.github/skills/lucy-memory-first/SKILL.md). Use that file directly; do not fork its content per host.

| Host | Adapter |
|---|---|
| GitHub Copilot | Run `installCopilotRepositorySkill(repositoryRoot)` from `@trylucy/agent-memory/onboarding`. It idempotently writes exact canonical bytes to `.github/skills/lucy-memory-first/SKILL.md`. |
| Grok client | Paste the canonical `SKILL.md` body into the workspace or agent custom instructions. Keep the title and rules; YAML front matter may be omitted when the field accepts plain instructions only. |
| Hermes | Use the [one-step install or pinned artifact](hermes.md). Lucy surfaces the canonical skill as MCP server `instructions` and canonical-derived tool metadata. The installer does not guess a native skills path; copy the canonical directory only when the host defines a supported target. |
| Generic instruction-only host | Paste the canonical `SKILL.md` body into persistent project instructions. YAML front matter may be omitted. |

The npm package includes the canonical file at `node_modules/@trylucy/agent-memory/.github/skills/lucy-memory-first/SKILL.md`, so adapters can copy it without fetching a second source.

Fully quit and relaunch the host after changing its connector or skill. A new conversation in the existing host process does not reload either layer. MCP can expose initialization instructions and canonical-derived tool metadata, but it cannot force a client to inject, activate, prioritize, or obey them; native skill loading remains host-owned.

## Verify setup

Verify the two layers independently.

### 1. MCP connected

1. Confirm the stdio command starts or the HTTP client connects to the MCP endpoint.
2. Check that `tools/list` returns exactly the four Lucy tools above. In hosts with prompt support, check that `prompts/list` lists `reconcile` and `prompts/get` returns its instructions.
3. Run a safe recall. An empty result is valid.
4. Submit a non-sensitive proposal and inspect its status.
5. Confirm a pending proposal is not described as saved.

### 2. Memory-first behavior installed

1. Confirm the host loaded the canonical `lucy-memory-first` skill or instructions.
2. Ask the host when it should recall Lucy memory.
3. Confirm it describes selective recall for durable context, not every prompt.
4. Confirm it treats proposals as human-governed and pending proposals as not saved.

Tool discovery does not prove the behavior layer is installed, and loading instructions does not prove the MCP process can connect.

## Recall search guidance

`scope` is an object, never a string:

- user: `{ "kind": "user" }`
- workspace: `{ "kind": "workspace" }`
- project: `{ "kind": "project", "id": "project_abc" }`

Minimal valid request: `{ "query": "indentation", "scope": { "kind": "user" } }`.

- Start with concise literal and distinctive substrings.
- Try spelling and spacing variants when phrasing may have changed.
- Supply known keys, kinds, and scopes when available.
- Broaden or narrow the query and filters iteratively.
- Do not conclude that memory is absent after one empty result.
- Distinguish a successful zero-match response from authentication, authorization, rate-limit, timeout, and service errors.

Never paste a credential into a tool argument, memory, justification, log, issue, or diagnostic bundle.

## Disconnect

Remove the Lucy server entry from the host and revoke the credential in Lucy. For Hermes, use `lucy-memory-mcp uninstall --client hermes` for a one-step install or `uninstallHermesLucyConfig` for a pinned artifact.

See [Quickstart](quickstart.md), [Troubleshooting](troubleshooting.md), and [Security](security.md).
