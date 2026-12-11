# MCPForge meta-tools

This file summarizes the tools currently registered by MCPForge. Source schemas
and descriptions in `src/tools/` are authoritative.

| Tool                           | Purpose and important behavior                                                                                                                                                                                        |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MCPForge_search_registry`     | Search the Official MCP Registry and local cache; optionally synchronize the cache.                                                                                                                                   |
| `MCPForge_inspect_server`      | Inspect a Registry manifest, package runtimes, arguments, required environment, and deprecation status.                                                                                                               |
| `MCPForge_install_and_connect` | Preview a Registry install plan. Requires `confirmExecution: true` after reviewing the source, command, arguments, and environment names before execution. Supports npm, PyPI, OCI, NuGet, and remote HTTP/SSE plans. |
| `MCPForge_manage_server`       | List/disconnect/remove servers; `connect` and `restart` first return a redacted execution review and require `confirmExecution: true`.                                                                                |
| `MCPForge_manage_secrets`      | Set, import, list, delete, and bind local secret values without returning raw values in listings.                                                                                                                     |
| `MCPForge_diagnose_server`     | Report runtime, endpoint, binding, child stderr, and MCPForge log diagnostics. Child stderr may contain sensitive output; review it before sharing.                                                                   |
| `MCPForge_upgrade_server`      | Preview or apply a Registry upgrade, verify startup, and roll back configuration if startup fails.                                                                                                                    |
| `MCPForge_export_config`       | Export a portable configuration bundle with secret values redacted.                                                                                                                                                   |
| `MCPForge_import_config`       | Import a bundle and report missing secret placeholders. Imports that enable auto-start require `confirmAutoConnect: true` after review.                                                                               |

MCPForge is an independent integration built on MCP specifications, the
official TypeScript SDK, and the Official MCP Registry. It is not affiliated
with or endorsed by upstream maintainers. See `THIRD_PARTY_NOTICES.md`.
