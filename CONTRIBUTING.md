# Contributing to MCPForge

Thanks for your interest in contributing. MCPForge is an independent gateway
project built on the Model Context Protocol specifications, SDK, and Registry
ecosystem. It is not an official Model Context Protocol project and is not
affiliated with or endorsed by the upstream maintainers.

## Scope

MCPForge focuses on Registry discovery and inspection, install planning,
downstream server lifecycle management, capability proxying, and safe local
configuration. Custom-server scaffolding, generated templates, and custom
server builder/test tools are out of scope. See [MCPForge-ROADMAP.md](./MCPForge-ROADMAP.md)
for current priorities and support limits.

## Development setup

Requirements:

- Node.js 22 or 24
- pnpm 10.33.0
- Optional downstream runtimes (for example `uv` or Docker) for integration tests

```powershell
pnpm install --frozen-lockfile
pnpm check
pnpm inspect:verify
```

`pnpm check` runs type checking, lint, formatting validation, and the offline
test suite. `pnpm inspect:verify` builds MCPForge and checks its exposed tool
schemas with the MCP Inspector. `pnpm test:integration` may use external
services, package registries, or downstream runtimes; run it only when those
dependencies are available.

## Change guidelines

- Keep changes focused and preserve the existing module boundaries.
- Add regression tests for new behavior and security-sensitive changes.
- Keep tool schemas, user documentation, `DASHBOARD.md`, and support claims in
  sync with implementation changes.
- Preserve secret references and never add real credentials, local state,
  generated output, or machine-specific configuration.
- Keep package execution shell-free and preserve network and authentication
  guardrails.
- Do not add support for a package family until its installation, integrity,
  update, and failure semantics are implemented and tested.

## Pull requests

Describe the user impact, relevant design decisions, and verification performed.
Call out compatibility changes, security implications, or new external
dependencies. Keep generated files and local runtime artifacts out of commits.

## Security reports

Do not open a public issue containing exploit details or credentials. Contact
the repository owner privately through GitHub to coordinate a responsible
disclosure. Never include live secrets in a report.
