# MCPForge

**MCPForge** is a meta-MCP gateway written in TypeScript. Connect it once to an MCP-compatible host to discover Registry servers, inspect manifests, install and manage downstream servers, proxy their capabilities, store secrets, diagnose failures, and export or import configuration.

MCPForge supports Registry-backed installs as well as explicitly configured local stdio commands and remote Streamable HTTP/SSE servers. Custom-server generation and custom-only test tools are out of product scope and are not registered.

MCPForge is an independent integration built on the Model Context Protocol
specifications, the official TypeScript SDK, and the Official MCP Registry
maintained by the [Model Context Protocol organization](https://github.com/modelcontextprotocol).
It is not an official MCP project and is not affiliated with or endorsed by the
upstream maintainers.

---

## Features

- Official Registry search and inspection, including local cache fallback and pagination.
- Registry installation for `npm`, `pypi`, `oci`, `nuget` (`dnx`), `streamable-http`, and `sse` servers (with manifest `runtimeHint`, argument validation, and `{variable}` template resolution).
- Child tool, resource, and prompt multiplexing under collision-safe `<alias>__<name>` namespaces.
- Secret storage (`secret://<key>` references in `config.json`) and bindings, server diagnostics, upgrades with config/secret rollback, and portable config bundles.
- Atomic config, cache, and secret writes with same-host file locks, outbound SSRF/DNS-rebinding IP pinning, authenticated HTTP `Host`/`Origin` guardrails, explicit execution review, bounded calls, structured logging, and secret masking.

---

## Prerequisites

- **Node.js** `>= 22.0.0`
- **pnpm** `>= 10.33.0`
- Optional runtimes for downstream servers:
  - `npx` (bundled with Node.js) for `npm` servers
  - `uv` / `uvx` for `pypi` servers
  - `docker` for `oci` container servers

### Support Matrix

| Area                         | Supported                                                                                  |
| ---------------------------- | ------------------------------------------------------------------------------------------ |
| Node.js                      | 22, 24 (CI-tested)                                                                         |
| MCP TypeScript SDK           | `@modelcontextprotocol/sdk` `^1.32.2`                                                      |
| CI operating systems         | Ubuntu, Windows                                                                            |
| Gateway transports           | stdio, authenticated Streamable HTTP                                                       |
| Registry packages            | npm, PyPI, OCI, NuGet (`dnx`), remote HTTP/SSE                                             |
| Unsupported package families | Cargo, MCPB (explicit compatibility error)                                                 |
| Remote HTTP security         | DNS pinning, redirect revalidation, private-network policy, TLS for non-loopback listeners |

---

## Installation & Build

```bash
pnpm install
pnpm build
```

Verify type safety, linting, formatting, and the test suite:

```bash
pnpm check
# or individually:
pnpm typecheck
pnpm lint
pnpm format:check
pnpm test
```

`pnpm test` runs the offline suite. Tests that require network access or package runtimes are opt-in:

```bash
pnpm test:integration
```

### MCP Inspector Verification

Launch the interactive web Inspector UI against MCPForge:

```bash
pnpm inspect
```

Run strict non-interactive inspection against MCPForge:

```bash
pnpm inspect:verify
pnpm inspect:cli
```

Run `pnpm inspect:verify` after changing MCPForge tool schemas or transports.

---

## Usage

### Stdio Transport (Default)

```bash
node dist/index.js
```

### Streamable HTTP Transport

```powershell
$env:MCPFORGE_HTTP_AUTH_TOKEN = '<use-a-long-random-token>'
node dist/index.js --http --port 3000 --host 127.0.0.1
```

Endpoints in HTTP mode:

- `POST /mcp` / `GET /mcp` / `DELETE /mcp` — MCP Streamable HTTP endpoint (stateful `mcp-session-id` sessions)
- `GET /health` — Health and active session count check

HTTP mode requires `--http-auth-token` or `MCPFORGE_HTTP_AUTH_TOKEN` for both loopback
and remote listeners. MCP clients must send `Authorization: Bearer <token>` on
MCP requests. Non-loopback listeners require TLS through `--tls-cert` and
`--tls-key`; alternatively, terminate TLS at a trusted proxy and keep MCPForge
bound to loopback. Do not commit the token, certificate, or private key.

---

## Host Configuration

### Claude Desktop (`claude_desktop_config.json`)

- **macOS:** `~/Library/Application Support/Claude/claude_desktop_config.json`
- **Windows:** `%APPDATA%\Claude\claude_desktop_config.json`

```json
{
  "mcpServers": {
    "mcpforge": {
      "command": "node",
      "args": ["/absolute/path/to/MCPForge/dist/index.js"]
    }
  }
}
```

### Cursor (`.cursor/mcp.json` or Global MCP Settings)

```json
{
  "mcpServers": {
    "mcpforge": {
      "command": "node",
      "args": ["/absolute/path/to/MCPForge/dist/index.js"]
    }
  }
}
```

For Streamable HTTP, configure your MCP client to send the required Bearer token
when connecting to `http://127.0.0.1:3000/mcp` (or the HTTPS URL for a TLS
listener). Avoid placing long-lived tokens in checked-in host configuration.

---

## Exposed Meta-Tools

| Tool                           | Description                                                                                                                                                                                                                           |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MCPForge_search_registry`     | Search the Official MCP Registry (or local cache for queries with fewer than 3 characters after trimming surrounding whitespace) with `stdio` / `http` / `all` transport filtering and optional `syncCache: "full" \| "incremental"`. |
| `MCPForge_inspect_server`      | Inspect full manifest, runtime commands, arguments, required env vars, and deprecation warnings for a server.                                                                                                                         |
| `MCPForge_install_and_connect` | Review a Registry install plan, confirm execution, optionally authorize a pre-registered OAuth client, and expose namespaced tools.                                                                                                   |
| `MCPForge_manage_server`       | Review then confirm `connect`/`restart`, or `disconnect`, `remove`, or `list` (with redacted env values and child `stderr` tails).                                                                                                    |
| `MCPForge_manage_secrets`      | Set, import `.env`, list keys and bindings, delete, or bind secrets without exposing values in status output.                                                                                                                         |
| `MCPForge_diagnose_server`     | Check runtime availability, optional remote endpoint reachability, bindings, child stderr, and MCPForge logs.                                                                                                                         |
| `MCPForge_upgrade_server`      | Preview or apply a registry upgrade with startup verification and rollback to the previous working config.                                                                                                                            |
| `MCPForge_export_config`       | Export registered server entries with environment and header values redacted.                                                                                                                                                         |
| `MCPForge_import_config`       | Import a portable bundle and report missing secret placeholders; confirm any auto-start entries.                                                                                                                                      |

### Explicit Local and Remote Servers

To register an explicit local stdio command or remote HTTP/SSE server, import a config bundle with `MCPForge_import_config`, then connect it with `MCPForge_manage_server`. There is no separate add-server tool. For local entries, the config schema's `source: "custom"` identifies a locally managed command; it does not mean the out-of-scope builder is supported.

Example bundle entries:

```json
{
  "format": "MCPForge-config",
  "version": 1,
  "servers": {
    "local-script": {
      "source": "custom",
      "transport": "stdio",
      "command": "node",
      "args": ["C:\\path\\to\\server.js"],
      "env": {},
      "autoConnect": false,
      "enabled": true
    },
    "hosted-server": {
      "source": "custom",
      "transport": "streamable-http",
      "url": "https://example.com/mcp",
      "env": {},
      "autoConnect": false,
      "enabled": true
    }
  }
}
```

Before Registry-backed execution, `MCPForge_install_and_connect` first returns
a review of the resolved source, executable, arguments, and environment names.
After reviewing it, call again with `confirmExecution: true` to execute. For
imported local or remote entries, `MCPForge_manage_server` similarly previews
the command/endpoint and network policy; set `confirmExecution: true` on the
`connect` or `restart` action to proceed. Put credentials in environment
variables or header bindings, not command-line arguments.

Importing a bundle that enables `autoConnect` also requires a separate
`confirmAutoConnect: true` after reviewing the aliases; otherwise the import
returns a review request without changing local state.

### Remote OAuth

For a remote HTTP/SSE server with OAuth enabled, register an OAuth client with the provider using the fixed loopback redirect URI `http://127.0.0.1:38127/oauth/callback` (or choose another port in the tool input). Then pass its client ID and optional secret in `MCPForge_install_and_connect.oauth`. MCPForge uses authorization-code with PKCE, returns an authorization URL, and reconnects after the browser returns to the loopback listener. Dynamic client registration is not performed.

OAuth tokens and client secrets are stored only in `~/.MCPForge/secrets.json`; config exports include the non-secret client ID and report OAuth state as a missing-secret placeholder. OAuth is limited to HTTPS remote endpoints, except loopback endpoints for local development. MCPForge and the authorizing browser must run on the same machine; remotely hosted MCPForge processes cannot receive this loopback callback.

---

## Local State Directory (`~/.MCPForge/`)

- `~/.MCPForge/config.json` — Registered servers and environment variables
- `~/.MCPForge/secrets.json` — Stored secrets and target bindings (permissions `0600` where supported)
- `~/.MCPForge/registry-cache.json` — Local Official MCP Registry snapshot and `lastSyncedAt` timestamp
- `~/.MCPForge/logs/MCPForge.log` — Structured Pino logs (mirrored to `stderr`, never `stdout`)

Secrets are stored as plaintext values in `secrets.json`, protected by owner-only
permissions on POSIX and the current user's profile ACL on Windows. The file is
not encrypted at rest by MCPForge. Protect the account and its profile storage,
and do not include local state in backups or support bundles unless you have
secured them appropriately.

## Upstream ecosystem and licensing

MCPForge's own source is licensed under MIT; see [LICENSE](./LICENSE).
MCP SDK and Inspector dependencies and the Registry service are maintained
upstream and remain subject to their own terms and licenses. See
[THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md) and
[CONTRIBUTING.md](./CONTRIBUTING.md).

## Project Roadmap

See the [MCPForge improvement roadmap](./MCPForge-ROADMAP.md) for the codebase review findings, confirmed Registry compatibility gaps, security priorities, and phased delivery plan.
