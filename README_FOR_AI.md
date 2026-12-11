# README_FOR_AI.md — MCPForge In-Scope Product Blueprint

> **INSTRUCTIONS FOR AI CODING AGENTS:**
> This is project guidance, not a substitute for reading the current source. Some sections below are historical implementation guidance and may be aspirational. Treat `src/`, `tests/`, [README.md](./README.md), [DASHBOARD.md](./DASHBOARD.md), and [MCPForge-ROADMAP.md](./MCPForge-ROADMAP.md) as the current sources of truth. Registry contracts are published by the upstream Model Context Protocol organization; this repository does not vendor a `docs/` reference tree.
>
> MCPForge is an independent project built on MCP specifications, the official TypeScript SDK, and the Official MCP Registry. It is not an official MCP project and is not affiliated with or endorsed by upstream maintainers. See [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md).

> **Scope boundary:** Custom-server building is out of product scope and legacy builder modules have been removed from the codebase (`MCPForge_build_custom_server`, `MCPForge_update_custom_server`, and `MCPForge_test_server`). Do not reintroduce scaffolding, templates, builder tools, or custom-server-specific test modes.

---

## 1. Project Overview & Domain Context

### 1.1 Purpose

**MCPForge** is a meta-MCP server and orchestration gateway. When connected to an MCP-compatible host (e.g., Claude Desktop, Cursor, Windsurf, Cline), it provides Registry discovery, manifest inspection, safe installation, lifecycle management, and capability proxying for downstream servers.

### 1.2 Key Features

1. **Registry Discovery & Search:** Query the Official MCP Registry (`https://registry.modelcontextprotocol.io`) and local caches to find servers by keyword, capabilities, or transport type.
2. **Automated Package Installation & Provisioning:** Parse `server.json` package manifests (`npm`, `pypi`, `oci`/Docker, or remote SSE/Streamable HTTP endpoints), verify runtimes (`npx`, `uvx`, `docker`), prompt for required environment secrets, and register servers into a persistent local state.
3. **Dynamic Connection & Tool Multiplexing (Proxy Engine):** Spawn child MCP servers (`stdio`) or connect to remote MCP servers (`Streamable HTTP` / `SSE`), aggregate their `tools`, `resources`, and `prompts`, and namespace/route calls seamlessly without forcing the user to manually edit host JSON configs for every new tool.
4. **Explicit Local and Remote Server Management:** Import configuration for a local stdio command or remote Streamable HTTP/SSE server, then connect and manage it alongside Registry-backed installations. These entries are explicit existing servers; this is not a custom-server generation feature.

### 1.3 Domain Glossary

- **Host / Upstream Client:** The AI application (e.g., Claude Desktop, Cursor) connected to MCPForge.
- **MCPForge Gateway:** Our server, which exposes meta-tools (`MCPForge_*`) and dynamically proxied child tools to the Host.
- **Downstream / Child Server:** A Registry-installed or explicitly configured local/remote MCP server connected by MCPForge.
- **Server Manifest (`server.json`):** The standardized JSON schema returned by the Official MCP Registry describing a server's `name`, `version`, `packages`, `remotes`, and required `environmentVariables`.
- **Namespace Prefix:** A collision-prevention prefix applied to proxied tools (e.g., `github__create_issue` or `postgres__query`).

---

## 2. Tech Stack & Strict Versions

### 2.1 Core Runtime & Language

- **Language:** TypeScript `5.9.x` (Strict mode enabled: `"strict": true`, `"noUncheckedIndexedAccess": true`).
- **Runtime:** Node.js `>= 22.0.0` (LTS) using native `fetch`, `node:child_process`, and ES Modules (`"type": "module"`).
- **Package Manager:** `pnpm` `10.33.0` (pinned in `package.json`).

### 2.2 Official MCP Dependencies

- **MCP SDK:** `@modelcontextprotocol/sdk` (latest `^1.x` — use `McpServer` and `Client` classes, `StdioServerTransport`, `StdioClientTransport`, `StreamableHTTPClientTransport`, and `SSEClientTransport`).
- **Schema Validation:** `zod` (`^4.6.7`) — mandatory for all MCP tool input schemas and Registry API response validation.

### 2.3 Local Persistence & Utilities

- **Local Config & Cache Storage:** Atomic, Zod-validated JSON files in `~/.MCPForge/` (`config.json` and `registry-cache.json`) with same-host file locks for read-modify-write operations; persisted files and the default state/log directories use owner-only permissions on POSIX. On Windows, rely on the current user's profile ACL to protect `~/.MCPForge/`.
- **Child Process & Runtime Detection:** `execa` (`^10.x`) for cross-platform spawning (`npx`, `uvx`, `docker`, `node`, `python`).
- **Logging:** `pino` (`^10.x`) configured strictly to write to `stderr` and `~/.MCPForge/logs/MCPForge.log`.

### 2.4 Banned Patterns & Guardrails

- **NEVER write to `stdout` (`console.log`)** when running over `stdio` transport — this corrupts JSON-RPC framing and crashes the MCP host connection. Always log to `stderr` (`console.error` or file logger).
- **NEVER use `any` or `@ts-ignore`**. Use `unknown` + Zod type narrowing.
- **NEVER hardcode API keys or secrets** in config files; store secret references and inject via `env` maps at process spawn time.

---

## 3. Official MCP Registry API & Database Specification

MCPForge integrates directly with the **Official MCP Registry REST API** (`https://registry.modelcontextprotocol.io`) and the `github.com/modelcontextprotocol/servers` ecosystem.

### 3.1 Base URLs & Endpoints

- **Production Base URL:** `https://registry.modelcontextprotocol.io`
- **OpenAPI Spec URL:** `https://registry.modelcontextprotocol.io/openapi.yaml`
- **Key Endpoints:**
  1. `GET /v0.1/servers` — List/search servers with cursor pagination.
     - Query params:
       - `search` (string): **CRITICAL RULE:** Must be at least **3 Unicode code points after trimming surrounding whitespace**, otherwise the API returns `HTTP 422`. If query is shorter, omit `search` and filter locally.
       - `version` (string): Pass `latest` to avoid duplicate historical versions.
       - `limit` (number): Page size (e.g., `50` or `100`).
       - `cursor` (string): Pagination cursor from `metadata.nextCursor`.
       - `updated_since` (RFC 3339 timestamp): For incremental local cache sync.
  2. `GET /v0.1/servers/{serverName}/versions/{version}` — Fetch full manifest for a server.
     - **CRITICAL RULE:** `serverName` contains slashes (e.g., `io.github.user/my-server`) and **MUST be URL-encoded** (`encodeURIComponent(serverName)` -> `io.github.user%2Fmy-server`).
     - `version` can be a SemVer string or `latest`.
  3. `GET /v0.1/servers/{serverName}/versions` — List all versions to find a non-deprecated fallback if `latest` has `_meta["io.modelcontextprotocol.registry/official"].status === "deprecated"`.

### 3.2 Registry Payload Parsing Rules

When parsing a server record from `/v0.1/servers`:

1. Check `record._meta?.["io.modelcontextprotocol.registry/official"]?.status`. Warn the user if status is `"deprecated"` and exclude `"deleted"`.
2. Inspect `server.packages[]` (for local execution) and `server.remotes[]` (for hosted HTTP/SSE servers):
   - `registryType: "npm"` -> Execute via `npx -y <identifier>@<version>` with `packageArguments` and `environmentVariables`.
   - `registryType: "pypi"` -> Execute via `uvx <identifier>==<version>` (fallback to `pipx` or `python -m`).
   - `registryType: "oci"` -> Execute via `docker run -i --rm <identifier>`.
   - `remotes[].type: "streamable-http" | "sse"` -> Connect directly via `StreamableHTTPClientTransport` or `SSEClientTransport` using `remotes[].url`.

---

## 4. Project Structure & File Naming

Use `kebab-case.ts` for all source files and `PascalCase` for classes/types.

```text
MCPForge/
├── package.json
├── tsconfig.json
├── README.md
├── README_FOR_AI.md
└── src/
    ├── index.ts                      # CLI entrypoint & transport bootstrap (stdio / HTTP)
    ├── server/
    │   ├── MCPForge-server.ts            # Main McpServer instance, capability registration & dynamic listChanged notifications
    │   └── router.ts                 # Namespaces & routes proxied tool/resource/prompt calls to child clients
    ├── registry/
    │   ├── client.ts                 # Typed HTTP client for registry.modelcontextprotocol.io/v0.1
    │   ├── cache.ts                  # Local JSON catalog cache with updated_since sync and a bounded entry count
    │   └── schemas.ts                # Zod schemas matching Official Registry OpenAPI spec
    ├── manager/
    │   ├── state-store.ts            # Persistent ~/.MCPForge/config.json config & secret mapping manager
    │   ├── secrets-store.ts          # Locally persisted secrets and bindings
    │   ├── oauth-client-provider.ts  # PKCE state, token persistence, and validated loopback callbacks
    │   ├── installer.ts              # Runtime checker (node/npx, uv/uvx, docker) & package pre-warmer
    │   └── connection-pool.ts        # Manages active MCP Client instances, bounded reconnect, & graceful shutdown
    ├── tools/
    │   ├── search-tools.ts           # MCPForge_search_registry, MCPForge_inspect_server
    │   ├── lifecycle-tools.ts        # MCPForge_install_and_connect, MCPForge_manage_server
    │   ├── advanced-tools.ts         # Secrets, diagnostics, and registry upgrade operations
    │   └── config-tools.ts           # Config import/export
    └── utils/
        ├── logger.ts                 # Strict stderr / file logger
        └── errors.ts                 # Standardized MCP McpError & user-friendly error formatters
```

---

## 5. Data Flow & State Management

### 5.1 Tool Aggregation & Namespacing Flow

```text
[Host AI (Claude/Cursor)]
       │  (stdio / Streamable HTTP)
       ▼
[MCPForge Gateway Server]
  ├── Native Meta-Tools:
  │     • MCPForge_search_registry
  │     • MCPForge_inspect_server
  │     • MCPForge_install_and_connect
  │     • MCPForge_manage_server (connect/disconnect/restart/remove/list)
  │     • MCPForge_manage_secrets / MCPForge_diagnose_server
  │     • MCPForge_upgrade_server / MCPForge_export_config / MCPForge_import_config
  │
  └── Dynamic Proxied Tools (from ConnectionPool):
        ├── [Child Client: filesystem] ──► exposes `filesystem__read_file`
        ├── [Child Client: github]     ──► exposes `github__search_repositories`
        └── [Child Client: analytics] ──► exposes `analytics__fetch_metrics`
```

### 5.2 Dynamic Capability Updates

Whenever a server is installed, imported, connected, disconnected, or removed:

1. `ConnectionPool` initializes an `@modelcontextprotocol/sdk` `Client`, calls `await client.connect(transport)`, and fetches `await client.listTools()`, `listResources()`, and `listPrompts()`.
2. `Router` registers/unregisters the namespaced handlers (`<serverAlias>__<toolName>`) on `MCPForgeServer`.
3. `MCPForgeServer` emits `server.sendToolListChanged()` (and resource/prompt list-changed notifications) so the Host AI immediately sees the newly connected server's tools without restarting.

### 5.3 Persistent State Schema (`~/.MCPForge/config.json`)

```json
{
  "version": "1.0.0",
  "servers": {
    "filesystem": {
      "registryName": "io.modelcontextprotocol/filesystem",
      "source": "registry",
      "transport": "stdio",
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "/Users/me/workspace"],
      "env": {},
      "autoConnect": true,
      "enabled": true
    },
    "local-weather": {
      "source": "custom",
      "transport": "stdio",
      "command": "node",
      "args": ["/absolute/path/to/local-server.js"],
      "env": {},
      "autoConnect": false,
      "enabled": true
    }
  }
}
```

The `source: "custom"` value is the current config schema's label for an explicitly managed local command; it does not imply support for generated custom servers.

---

## 6. Core Components & Meta-Tool Specifications

In-scope native MCP tools inside `src/tools/` include:

1. **`MCPForge_search_registry`**
   - **Inputs:** `query` (string), `limit` (number, default `15`), `transportFilter` (optional enum: `stdio`, `http`, `all`).
   - **Behavior:** Calls `GET /v0.1/servers?version=latest` (passing `search` only if `query.trim()` has at least 3 Unicode code points, otherwise filtering local cache). Returns clean summaries: `name`, `description`, `version`, `status`, `packageTypes`, and required `envVars`.
2. **`MCPForge_inspect_server`**
   - **Inputs:** `serverName` (string), `version` (string, default `"latest"`).
   - **Behavior:** URL-encodes `serverName`, fetches `GET /v0.1/servers/{encoded}/versions/{version}`, and extracts exact installation prerequisites, arguments, and required environment variables so the LLM knows what parameters to ask the user for before installing.
3. **`MCPForge_install_and_connect`**
   - **Inputs:** `serverName` (string), `alias` (string), `confirmExecution` (required as `true` after reviewing the first-call preview), `args` (optional `string[]`), `env` (optional `Record<string, string>`), `runtimePreference`, and optional pre-registered OAuth settings for remote HTTP/SSE servers.
   - **Behavior:**
     1. Resolves the selected manifest from the Registry.
     2. Verifies required runtime binary exists on `PATH` (e.g., checks `npx --version` or `uvx --version`).
     3. Validates all `isRequired: true` environment variables from the manifest are present in `env`. If missing, returns a structured message listing missing keys instead of failing silently.
     4. Saves entry to `~/.MCPForge/config.json`, connects via `ConnectionPool`, and triggers `sendToolListChanged()`.
   - **OAuth:** Uses authorization-code with PKCE and a fixed loopback callback (`http://127.0.0.1:38127/oauth/callback` by default). Return the authorization URL when sign-in is required, validate callback state, exchange the code, then reconnect with the saved token. Client secrets, tokens, PKCE verifier, and discovery state belong in `SecretsStore`, never the config bundle. Do not silently fall back to dynamic registration.
4. **`MCPForge_manage_server`**
   - **Inputs:** `alias` (string), `action` (`"connect" | "disconnect" | "restart" | "remove" | "list"`), `envUpdates` (optional `Record<string, string>`).
   - **Behavior:** Lifecycle control for installed servers, health status reporting, and stderr tail inspection if a child process crashed.
5. **Additional in-scope management tools:** `MCPForge_manage_secrets`, `MCPForge_diagnose_server`, `MCPForge_upgrade_server`, `MCPForge_export_config`, and `MCPForge_import_config` support secret handling, diagnostics, upgrades, and portable explicit server configuration.

---

## 7. Step-by-Step Implementation Roadmap

The first three phases below describe the implemented foundation. Prioritized follow-up work is maintained in [MCPForge-ROADMAP.md](./MCPForge-ROADMAP.md); keep documentation updates alongside P0/P1 changes.

### Phase 1: Project Initialization & Core Skeleton

1. Initialize Node.js TypeScript project (`pnpm init`, `tsconfig.json` with `NodeNext` module resolution, `ES2022` target).
2. Install core dependencies:
   ```bash
   pnpm add @modelcontextprotocol/sdk zod execa pino
   pnpm add -D typescript @types/node tsx vitest
   ```
3. Implement `src/utils/logger.ts` (strict `stderr` + `~/.MCPForge/logs/MCPForge.log` output) and `src/utils/errors.ts`.
4. Create `src/server/MCPForge-server.ts` and `src/index.ts` supporting `StdioServerTransport` by default (and optional `--http --port 3000` via `StreamableHTTPServerTransport`).
5. **Milestone 1 Check:** Run `pnpm build` and verify the server responds cleanly to an MCP `initialize` JSON-RPC request over `stdio`.

### Phase 2: Official MCP Registry Client & Local Aggregator Cache

1. Implement `src/registry/schemas.ts` using Zod to parse `/v0.1/servers` responses, `_meta["io.modelcontextprotocol.registry/official"]`, `packages[]`, and `remotes[]`.
2. Implement `src/registry/client.ts` with:
   - Automatic `encodeURIComponent(serverName)` handling.
   - Guardrail for the `>= 3` character `search` query rule (falling back to cached local search when `< 3` chars).
   - Cursor pagination helper (`fetchAllLatestServers()`).
3. Implement `src/registry/cache.ts` storing a local snapshot in `~/.MCPForge/registry-cache.json` with incremental sync via `?updated_since=<ISO_TIMESTAMP>`.
4. Expose `MCPForge_search_registry` and `MCPForge_inspect_server` tools.
5. **Milestone 2 Check:** Write integration tests in `tests/registry.test.ts` verifying search, URL-encoding for `io.modelcontextprotocol/everything`, and deprecation detection.

### Phase 3: Installer, Connection Pool & Tool Multiplexer (Proxy)

1. Implement `src/manager/state-store.ts` with atomic file writes to `~/.MCPForge/config.json`.
2. Implement `src/manager/installer.ts` to map `npm`, `pypi`, `oci`, and `remote` manifest definitions into spawn commands/URLs and validate local binaries (`npx`, `uvx`, `docker`).
3. Implement `src/manager/connection-pool.ts` and `src/server/router.ts`:
   - Connect to child servers using `@modelcontextprotocol/sdk` `Client`.
   - Namespace child tools as `<alias>__<toolName>` (sanitizing invalid characters to match `^[a-zA-Z0-9_-]{1,64}$`).
   - Forward `callTool`, `readResource`, and `getPrompt` requests to the owning child `Client` and return exact results/errors.
   - Handle child process crashes gracefully (mark server `degraded`, capture `stderr`, emit `sendToolListChanged()`).
4. Expose `MCPForge_install_and_connect` and `MCPForge_manage_server`.
5. **Milestone 3 Check:** Connect a reference server (e.g., `@modelcontextprotocol/server-memory` or `everything`) through MCPForge and invoke one of its namespaced tools end-to-end.

### Phase 4: Hardening, Security & Documentation

1. Add security guardrails:
   - Mask environment variable values in `MCPForge_manage_server(action="list")` outputs (`***REDACTED***`).
   - Add timeout wrappers (`30s` default) on all proxied tool calls so a hung child server never freezes MCPForge.
   - Resolve and validate remote endpoint IPs and revalidate/pin destinations at connection and redirect boundaries to prevent DNS rebinding, while allowing explicitly configured loopback development.
   - Make secret placeholders/bindings safe across config import/export and upgrade rollback; never persist resolved plaintext credentials in config.
2. Keep `README.md`, `README_FOR_AI.md`, `DASHBOARD.md`, and tool descriptions synchronized with implementation changes.
3. Run offline checks with `pnpm check`; run network/package-runtime scenarios separately with `pnpm test:integration`.

---

## 8. Definition of Done (Agent Verification Checklist)

Before marking any task or phase complete, the AI agent must verify:

- [ ] `pnpm typecheck` passes with zero errors (`strict: true`).
- [ ] Zero `console.log` statements exist anywhere in `src/` (all logs routed to `stderr` or file).
- [ ] All Registry API calls properly URL-encode `serverName` and enforce the 3-character minimum on `search`.
- [ ] Tool names exposed to the Host strictly match MCP regex requirements (`^[a-zA-Z0-9_-]{1,64}$`).
- [ ] Child processes are cleanly terminated on `SIGINT` / `SIGTERM` (`process.on('exit')`).
- [ ] After modifying MCPForge tools/schemas/transports, run `pnpm inspect:verify` to verify `tools/list` and `--strict` schema compliance via `@modelcontextprotocol/inspector`.
