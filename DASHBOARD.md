# MCPForge Project Dashboard

**Last Updated:** 2026-12-11
**Project Status:** Implemented and maintained

## Executive Summary

MCPForge is a TypeScript meta-MCP gateway for Node.js 22+. It connects to MCP hosts over stdio or Streamable HTTP, searches the Official MCP Registry, inspects manifests, installs and manages child servers, and proxies tools/resources/prompts. Explicit local stdio commands and remote Streamable HTTP/SSE server definitions can also be imported and managed.

**Scope note:** Custom-server generation and custom-only test tools are out of product scope and have been removed from the source tree.

See [MCPForge-ROADMAP.md](MCPForge-ROADMAP.md) for prioritized planned work. Current implementation details below should not be read as claims that planned hardening is already complete.

## Current Architecture

| Area                          | Implementation                                                                                                                                                                                                                                         |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| CLI entrypoint                | [src/index.ts](src/index.ts)                                                                                                                                                                                                                           |
| MCP server and lifecycle      | [src/server/MCPForge-server.ts](src/server/MCPForge-server.ts)                                                                                                                                                                                         |
| Streamable HTTP transport     | [src/server/http-transport.ts](src/server/http-transport.ts)                                                                                                                                                                                           |
| Child capability routing      | [src/server/router.ts](src/server/router.ts)                                                                                                                                                                                                           |
| Registry client and schemas   | [src/registry/client.ts](src/registry/client.ts), [src/registry/schemas.ts](src/registry/schemas.ts)                                                                                                                                                   |
| Registry cache                | [src/registry/cache.ts](src/registry/cache.ts)                                                                                                                                                                                                         |
| Persistent server state       | [src/manager/state-store.ts](src/manager/state-store.ts)                                                                                                                                                                                               |
| Secret storage and bindings   | [src/manager/secrets-store.ts](src/manager/secrets-store.ts), [src/manager/secret-refs.ts](src/manager/secret-refs.ts)                                                                                                                                 |
| OAuth client provider         | [src/manager/oauth-client-provider.ts](src/manager/oauth-client-provider.ts)                                                                                                                                                                           |
| Runtime and install planning  | [src/manager/installer.ts](src/manager/installer.ts)                                                                                                                                                                                                   |
| Child process connection pool | [src/manager/connection-pool.ts](src/manager/connection-pool.ts)                                                                                                                                                                                       |
| Meta-tools                    | [src/tools/search-tools.ts](src/tools/search-tools.ts), [src/tools/lifecycle-tools.ts](src/tools/lifecycle-tools.ts), [src/tools/advanced-tools.ts](src/tools/advanced-tools.ts), [src/tools/config-tools.ts](src/tools/config-tools.ts)               |
| Logging, locks, network, CLI  | [src/utils/logger.ts](src/utils/logger.ts), [src/utils/errors.ts](src/utils/errors.ts), [src/utils/file-lock.ts](src/utils/file-lock.ts), [src/utils/network-policy.ts](src/utils/network-policy.ts), [src/utils/inspector.ts](src/utils/inspector.ts) |

## Exposed Meta-Tools

| Tool                           | Purpose                                                                                                                                  |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `MCPForge_search_registry`     | Search the Registry or local cache.                                                                                                      |
| `MCPForge_inspect_server`      | Inspect a server manifest and runtime requirements.                                                                                      |
| `MCPForge_install_and_connect` | Review a Registry install plan, then install and connect after explicit confirmation; supports optional manual OAuth for remote servers. |
| `MCPForge_manage_server`       | Review explicit local/remote servers, then connect or restart after explicit confirmation; also disconnect, remove, or list servers.     |
| `MCPForge_manage_secrets`      | Set, import, list, delete, or bind secrets.                                                                                              |
| `MCPForge_diagnose_server`     | Check runtime, endpoint, bindings, stderr, and log evidence.                                                                             |
| `MCPForge_upgrade_server`      | Preview or apply an upgrade with startup rollback.                                                                                       |
| `MCPForge_export_config`       | Export a secret-redacted configuration bundle.                                                                                           |
| `MCPForge_import_config`       | Import a bundle and identify missing secret placeholders.                                                                                |

## Beginner Walkthrough: Operating MCPForge

MCPForge is the MCP server you connect to your host (such as Claude Desktop or
Cursor). Once connected, use its `MCPForge_*` tools to discover and manage
other MCP servers. Tools from those child servers then appear in the same host,
prefixed with the alias you chose: `<alias>__<toolName>`.

### 1. Build MCPForge and connect your host

From the project directory, install dependencies and build:

```powershell
pnpm install
pnpm build
```

Add MCPForge to your MCP host's configuration. For example, in the Windows
Claude Desktop configuration at `%APPDATA%\Claude\claude_desktop_config.json`,
add an entry like this, replacing the path with the absolute path to your
checkout:

```json
{
  "mcpServers": {
    "mcpforge": {
      "command": "node",
      "args": ["C:\\path\\to\\MCPForge\\dist\\index.js"]
    }
  }
}
```

Restart or refresh the host. It launches MCPForge over stdio and should show
the `MCPForge_*` tools. Keep this gateway entry configured: installing another
server adds a child behind MCPForge; it does not require adding that child
separately to the host configuration.

For local HTTP testing instead, run `node dist/index.js --http --port 3000 --http-auth-token <token>` and
point an MCP client to `http://127.0.0.1:3000/mcp`. The default host is
loopback-only and enforces `Host`, `Origin`, and Bearer-token authentication.
Non-loopback binding requires `--allow-remote-http`, an auth token, and TLS via
`--tls-cert` and `--tls-key`.

### 2. Find a server and check what it needs

Call `MCPForge_search_registry` with a keyword and a reasonable result limit:

```json
{
  "query": "filesystem",
  "limit": 10,
  "transportFilter": "stdio"
}
```

Choose a result and pass its full registry name to
`MCPForge_inspect_server`. Inspection shows the available package/runtime,
launch details, required environment variables, and any deprecation warning.
Use that information to check prerequisites before installing. Typical local runtimes are `npx` (or `bunx`/`npm`) for npm packages, `uvx` (or `pipx`) for Python packages, `dnx` for NuGet packages, and Docker (or Podman) for OCI packages.

Searches shorter than three characters after trimming surrounding whitespace use the local cache.
If you need to refresh it, `MCPForge_search_registry` accepts
`syncCache: "incremental"` or `"full"`; full synchronization can take longer.

### 3. Install, connect, and use child tools

Call `MCPForge_install_and_connect` with the exact registry name and a
descriptive, unique alias. For example:

```json
{
  "serverName": "io.github.modelcontextprotocol/server-memory",
  "alias": "memory"
}
```

The first call checks the plan and returns a review of the resolved source,
executable, arguments (sensitive-looking values redacted), and environment
names. Review those details and the package's trust implications, then call
again with `"confirmExecution": true` to execute. If required environment
variables are missing, the result tells you which are needed; supply them
securely and retry. For reusable credentials, first call `MCPForge_manage_secrets` with
`action: "set"` and a key/value, then bind it to a server alias and environment
variable using `action: "bind"`, `targetType: "env"`, and `targetName`.
Secret values are not shown in status listings or config exports.

After connection, refresh the host's tool list. Child tools appear as names
such as `memory__create_entities`; call those names as normal tools. Child
resources and prompts are also routed through MCPForge where the child
provides them.

For OAuth-protected remote servers, provide a pre-registered client in the
optional `oauth` input. If the result is `authorization_required`, open the
returned authorization URL in a browser on the same machine and complete sign
in. MCPForge reconnects after the loopback callback.

### 4. Check status and recover from problems

Use `MCPForge_manage_server` with `action: "list"` to see connected server
status and aliases. For a specific server, `action: "restart"`, `"connect"`,
or `"disconnect"` requires the alias. Connect/restart first return a redacted
execution review; confirm with `"confirmExecution": true` only after review.
Use `"remove"` when you want to delete the stored registration and disconnect it.

When a server does not connect or a tool fails:

1. Call `MCPForge_diagnose_server` with its alias. Review runtime availability,
   missing bindings, endpoint reachability (for remote servers), child stderr,
   and suggested fixes.
2. Resolve missing runtimes or credentials. Use `MCPForge_manage_secrets` for
   stored secret values/bindings rather than placing credentials in notes or
   documentation.
3. If you changed environment configuration, use `MCPForge_manage_server`
   with `action: "restart"` and the appropriate `envUpdates`, or reconnect.
4. Retry the child tool. Use `MCPForge_manage_server` to reconnect or restart
   the configured child when appropriate.

### 5. Register explicit local or remote servers

Explicit local stdio commands and remote HTTP/SSE endpoints can be registered
through `MCPForge_import_config`, then connected with
`MCPForge_manage_server`. The config schema currently uses `source: "custom"`
for explicitly managed commands; this does not enable or imply custom-server
generation. There is no separate add-server tool.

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

Pass the bundle to `MCPForge_import_config`, then call
`MCPForge_manage_server` with `action: "connect"` and the desired alias. Review
the returned command/endpoint and network policy, then confirm with
`"confirmExecution": true`. If an imported entry has `autoConnect: true`, the
import first returns the affected aliases for review; retry with
`"confirmAutoConnect": true` only if you intend them to run at startup. Only
import commands and endpoints that you trust.

### 6. Back up or move MCPForge configuration

Call `MCPForge_export_config` to create a portable bundle. It redacts
environment/header values and leaves OAuth tokens and client secrets in the
local secrets file. Copy secrets using a secure channel, not the exported
bundle. On another machine, call `MCPForge_import_config` with `bundleJson` or
`bundlePath`; inspect `missingSecretPlaceholders`, restore those secrets with
`MCPForge_manage_secrets`, and then connect servers as needed.

## Local State

| Path                              | Content                                               |
| --------------------------------- | ----------------------------------------------------- |
| `~/.MCPForge/config.json`         | Registered server entries and runtime configuration.  |
| `~/.MCPForge/secrets.json`        | Secret values and environment/header bindings.        |
| `~/.MCPForge/registry-cache.json` | Cached Registry records and synchronization metadata. |
| `~/.MCPForge/logs/MCPForge.log`   | Structured Pino log output.                           |

## Quality Gates

| Check                | Command                 | Expected Result                           |
| -------------------- | ----------------------- | ----------------------------------------- |
| TypeScript typecheck | `pnpm typecheck`        | 0 errors                                  |
| Lint                 | `pnpm lint`             | 0 errors                                  |
| Formatting           | `pnpm format:check`     | 100% formatted                            |
| Offline tests        | `pnpm test`             | Pass                                      |
| Integration tests    | `pnpm test:integration` | Opt-in, requires network/package runtimes |
| Combined check       | `pnpm check`            | Typecheck, lint, format, and tests pass   |
| Strict Inspector     | `pnpm inspect:verify`   | 0 schema errors and 0 warnings            |

## Test Coverage

| Suite                                                            | Scope                                                                           |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| [tests/milestone1.test.ts](tests/milestone1.test.ts)             | Core server, stdio/HTTP transport, and error handling.                          |
| [tests/registry.test.ts](tests/registry.test.ts)                 | Registry schemas, search, pagination, cache, and retry behavior.                |
| [tests/milestone3.test.ts](tests/milestone3.test.ts)             | Install planning, lifecycle management, and proxy routing.                      |
| [tests/security.test.ts](tests/security.test.ts)                 | Path, alias, SSRF/DNS-rebinding, HTTP exposure, secret, and timeout guardrails. |
| [tests/oauth.test.ts](tests/oauth.test.ts)                       | OAuth credential persistence, callback validation, and reconnect.               |
| [tests/inspector.test.ts](tests/inspector.test.ts)               | MCP Inspector strict schema verification.                                       |
| [tests/host-integration.test.ts](tests/host-integration.test.ts) | Live stdio host integration.                                                    |

## Security and Reliability

- MCP stdio transport keeps JSON-RPC data on stdout and writes logs only to stderr or the log file.
- Registry and config data are Zod-validated.
- Config, secret, and cache writes use temporary files followed by atomic rename; the state and log directories are private, and persisted files use owner-only permissions on POSIX. On Windows, protect the MCPForge directory with the current user's profile ACL.
- Cache, config, and secret read-modify-write operations use same-host file locks to avoid lost updates across MCPForge processes.
- Plaintext env/header credentials supplied on install, import, update, or connect are moved to `~/.MCPForge/secrets.json` and stored only as `secret://<key>` references in `config.json`.
- Secret values are masked in server status output, redacted from dry-run previews and config exports, and preserved across redacted re-imports and upgrade rollbacks.
- Remote transports accept only HTTP and HTTPS URLs without embedded credentials.
- Outbound remote connections resolve DNS, reject private, loopback, link-local/metadata, multicast, and reserved IP ranges, pin the validated IP on the socket to prevent DNS rebinding, and revalidate every redirect target (with explicit loopback allowance for `source: "custom"` or `allowLoopback: true`).
- Child tool calls, resource reads, and prompt gets use bounded calls with cancellation propagation and a 30-second default timeout.
- Child crashes mark servers degraded and unregister stale capabilities; downstream `list_changed` notifications refresh only the affected capability subset.
- Server upgrades verify startup and restore both previous config and prior secrets if startup fails.

## Known Tradeoffs

- Registry cold starts use a bounded initial cache window. Use `syncCache: "full"` for complete catalog synchronization.
- Remote HTTP/SSE servers support OAuth 2.1 authorization-code with PKCE for manually registered clients. Dynamic client registration is not supported. The callback binds to `127.0.0.1:38127` by default; configure another port when installing and register the exact loopback redirect URI with the provider. MCPForge and the authorizing browser must run on the same machine.
- OAuth tokens, client secrets, PKCE verifiers, and discovery state are stored in the local secrets file and excluded from config exports. OAuth requires HTTPS except for loopback test endpoints. OAuth callback flows support one active listener per configured port.
- Cargo (`cargo install`) and MCPB artifact execution remain unsupported in install planning and fail with explicit `UNSUPPORTED_PACKAGE` compatibility messages.
- File locks target processes on the same host; shared network filesystems and multi-host state directories are not supported.

## Verification History

- TypeScript compilation, ESLint, Prettier, and offline Vitest suites pass with local binaries.
- MCP Inspector tool discovery includes all 9 meta-tools with 0 schema errors and 0 warnings.
- Strict Inspector schema validation should be run after any tool or transport schema change.
- Network and package-installation integration tests remain opt-in through `pnpm test:integration`.

## Reference

- [README.md](README.md) — installation and usage
- [README_FOR_AI.md](README_FOR_AI.md) — development architecture and implementation blueprint
- [package.json](package.json) — scripts and dependencies
- [tsconfig.json](tsconfig.json) — TypeScript compiler configuration
