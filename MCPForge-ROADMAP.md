# MCPForge Improvement Roadmap

**Review baseline:** 2026-12-09
**Scope:** MCPForge source, tests, and repository documentation. Upstream MCP and Registry references are linked rather than vendored.

This roadmap is based on the implementation in `src/`, the current offline test suite, and the upstream Registry API and `server.json` contracts. It distinguishes shipped behavior from follow-up work; it is not a claim that every Registry package type or production hardening feature is already supported.

## Product Scope

MCPForge focuses on discovering and searching Registry servers, inspecting their manifests and requirements, and safely installing, connecting, and managing downstream MCP servers. Explicit local stdio commands and remote Streamable HTTP/SSE servers remain in scope alongside Registry-backed installs; local and remote definitions can be imported as config entries and then connected and managed.

Custom-server generation and maintenance are out of scope: do not add or plan scaffolding, generated templates, custom-server build/update workflows, or custom-server-specific test modes. This includes `MCPForge_build_custom_server`, `MCPForge_update_custom_server`, and the custom-only `MCPForge_test_server`. These legacy builder tools are not part of the current source tree and must not be reintroduced.

## Review Summary

MCPForge has a working TypeScript gateway with stdio and Streamable HTTP entry points, Registry discovery and caching, package install planning, proxied child capabilities, OAuth, secret management, config import/export, and diagnostics. It can also manage explicitly configured local stdio commands and remote HTTP/SSE servers. The current module boundaries are recognizable and the existing `pnpm check` passed before the review changes.

The review covered:

- CLI startup/shutdown and HTTP session handling.
- Registry schemas, request client, pagination, status metadata, and local cache.
- Installer planning, persistent server state, secret storage, OAuth, and connection lifecycle.
- Tool/resource/prompt routing and timeout behavior.
- Config bundle handling and explicit local/remote server configuration.
- Tests and project documentation, compared with the upstream Registry API, package, and server JSON specifications.

The current offline `pnpm check` passes after the storage-permission hardening described below.

### Completed in this review

- Corrected Registry short-query validation to count Unicode code points after trimming surrounding whitespace, matching the Registry API rule. Internal whitespace is retained and counted.
- Included declared Registry `runtimeArguments` when constructing npm, PyPI, and OCI package launch commands.
- Added focused regression coverage for internal whitespace, Unicode, and OCI runtime arguments.
- Added secret-reference persistence for install, import, bind, upgrade, and connection-time migration flows.
- Removed legacy custom-server generation/test meta-tools from MCPForge registration.
- Added structured manifest argument values and NuGet (`dnx`) package planning; Cargo remains an explicit unsupported implementation and MCPB fails with a compatibility reason.
- Added atomic owner-only POSIX writes for config, secrets, and Registry cache snapshots, plus private POSIX state/log directories and an owner-only log file.

## Confirmed Gaps and Risks

The following reflects the current implementation; completed controls are summarized
in the P0 section and must not be repeated as if they were outstanding.

1. **Persisted file permissions need platform verification.** Config, secrets, and Registry cache snapshots are atomically replaced with owner-only POSIX permissions; the default MCPForge and log directories are private, and the log file is owner-only. Windows relies on the user's profile ACL; document and verify that deployment assumption.
2. **Third-party execution consent is not a distinct, reviewable step.** Registry package installation and explicit local commands execute code. Ensure users can inspect the resolved command, arguments, source, and trust implications before execution; do not silently broaden execution or auto-connect behavior.
3. **Secret-safe logging needs continued verification.** Secret values are persisted as references, resolved at runtime, and exports/status redact values. Add coverage for errors and child stderr paths so credentials cannot leak through diagnostics or logs.
4. **Reconnect recovery has limits.** Per-alias lifecycle operations are serialized, stale registrations are removed, and list-change notifications refresh affected capabilities. Consecutive failed retries use bounded backoff and expose status, but repeated successful-yet-short-lived flapping still needs fault-injection coverage and an explicit stability/reset policy.
5. **Concurrent work is only partly bounded.** Child connections, capability-list pagination, and proxied call timeouts are bounded. Concurrent proxied calls, HTTP-session resource ownership, and cache growth still need explicit policies and stress tests.
6. **Registry package support remains selective.** npm, PyPI, OCI, NuGet, and remote HTTP/SSE plans are supported. Cargo and MCPB remain explicitly unsupported; do not enable either until install, integrity, update, and failure semantics are designed and tested.
7. **Documentation and tests must track the implementation.** `README.md` and `DASHBOARD.md` describe shipped behavior, `README_FOR_AI.md` is guidance, and this roadmap tracks gaps. Keep status claims synchronized and pin behavior whose accidental drift would affect security or compatibility.

## Prioritized Plan

### P0 — Security and State Integrity

**Goal:** Keep credentials private and make trust boundaries explicit before expanding deployment use.

**Implemented and covered:** Secret values are migrated to `SecretsStore` references and resolved only at runtime; import/export and upgrade rollback preserve secret references; HTTP defaults to loopback and remote binding requires explicit enablement plus bearer authentication, with Host/Origin checks and bounded sessions; outbound HTTP resolves and validates addresses, pins the selected IP, and revalidates redirects; explicit loopback/private-network exceptions are policy-controlled. State snapshots use atomic replacement and owner-only POSIX file modes; the default state/log directories and log file are private on POSIX.

- Verify runtime permissions and migration behavior on Windows; document that Windows access control is provided by the user's profile ACL rather than POSIX mode bits.
- Audit all logs, diagnostics, tool results, and errors for secret leakage, including child stderr and OAuth state; add regression tests for any uncovered paths.
- Keep the user-visible review/consent boundary for executing Registry packages and explicit local commands. Show the resolved source, executable, arguments, and network implications before execution; keep sensitive argument values redacted.
- Preserve the tested trust boundaries when changing HTTP, OAuth, secret, or outbound-network behavior; keep explicit local loopback workflows constrained and regression-tested.

**Exit criteria:** Stored JSON files are owner-only on POSIX; Windows deployment assumptions are explicit; no secret values leak through observable outputs; execution consent is reviewable; HTTP and outbound-network guardrails remain covered by focused tests.

### P1 — Registry Contract and Installer Compatibility

**Goal:** Make installed package behavior match the supported `server.json` contract and make unsupported cases clear.

- Keep normalized launch-plan behavior and representative Registry manifest fixtures covered as the supported package contract evolves.
- Keep explicit local stdio commands and remote HTTP/SSE definitions supported alongside Registry-backed installs through the existing config import and lifecycle management flows; document the required config shape and limitations without implying a dedicated add-server tool.
- Continue to report actionable incompatibility for unsupported runtime hints and package families.
- Preserve argument ordering, repeated values, required-value validation, and shell-free argv construction in launch-plan regression tests.
- Cargo remains unsupported until its install/update semantics are explicit; MCPB requires pinned download, hash verification, safe extraction, and executable integrity checks before support.
- Keep unsupported package types visible in inspection, but return a clear compatibility explanation from install planning.
- Validate full `server.json` examples from the supplied docs with fixtures, including OCI runtime args, package args, remotes, headers, and metadata.
- Test status-aware upgrade and fallback behavior against deprecated latest versions, deleted versions, and version history pagination.
- Update `DASHBOARD.md`, relevant tool descriptions, and supported-feature documentation in the same changes that add or change package/runtime behavior; do not defer these updates to a later documentation phase.

**Exit criteria:** Every advertised package family has install-plan and runtime tests; unsupported families fail with a named actionable reason; no required manifest argument is silently omitted.

### P2 — Connection Reliability and Capability Lifecycle

**Goal:** Make long-lived gateway sessions resilient without hiding child failures.

- Keep bounded reconnect with exponential backoff and jitter; expose attempts and terminal state in server status and test repeated connection failures.
- Add fault-injection tests for rapid child flapping, active calls during disconnect/reconnect, and concurrent lifecycle requests; verify no stale capabilities or orphaned processes remain.
- Define and enforce a configurable limit for concurrent proxied calls. Child connections, per-alias lifecycle operations, capability refresh, timeouts, cancellation propagation, and list pagination already have bounds or serialization.

**Exit criteria:** Fault-injection tests cover child exit/flapping during active calls, transient remote failure, lifecycle races, deterministic cleanup, notification refresh, cancellation, and shutdown; status never reports connected after failed registration.

### P3 — Registry Cache and HTTP Session Scale

**Goal:** Bound resource use and clarify consistency for multiple MCP clients.

- Keep a maximum catalog size and defined pruning behavior, and document whether cached inspection/install is allowed when Registry access is unavailable.
- Add metrics for Registry latency/retries, cache age/sync completeness, active sessions, child connection state, and proxied-call latency/failures.
- Document that each HTTP session owns a gateway instance and child pool; test load and shutdown at the existing session and child-connection limits before considering shared pools.
- Make readiness distinguish process liveness from Registry/cache readiness and child-server health.

**Exit criteria:** A documented session/state ownership model; bounded resource behavior; operational signals and load tests demonstrate graceful degradation under Registry and child-server failures.

### P4 — Release Quality and Documentation Verification

**Goal:** Keep implementation claims verifiable and make routine contribution safer. Routine documentation updates happen with P0/P1 changes, not at this phase.

- Maintain an explicit support matrix for Node.js, MCP SDK, transports, and Registry package families.
- Separate offline unit/integration tests from network/runtime-dependent tests and run the latter in a controlled CI job.
- Keep CI for `pnpm check`, Inspector strict validation, and supported Node versions; add a controlled dependency/security review job.
- Treat the upstream Registry references as the contract source; link to relevant references and record deviations intentionally.
- Audit `README.md`, `README_FOR_AI.md`, `DASHBOARD.md`, and tool descriptions for consistency with shipped behavior before release.
- Add a release checklist for dependency updates, config migration, compatibility, security review, and rollback.
- Fold general modularity and maintainability work into the relevant Registry, lifecycle, persistence, and routing changes; keep module boundaries focused and extract shared code only when it reduces duplication.

**Exit criteria:** The advertised support matrix is backed by CI, all docs agree on supported behavior, and releases have reproducible validation and migration notes.

## Suggested Delivery Sequence

1. Complete P0 secret handling and HTTP exposure policy, including upgrade rollback preservation and synchronized docs/tool descriptions.
2. Complete P1 launch planning and supported package-family decisions, updating the dashboard and relevant tool descriptions in the same change.
3. Complete P2 connection state and reconnect behavior.
4. Complete P3 operational limits and HTTP session model.
5. Complete P4 CI, support matrix, modularity improvements, and final documentation consistency verification.

## Implementation Status

**Updated:** 2026-12-11

- P0: HTTP loopback and remote listeners require authentication; non-loopback listeners require TLS. Registry and explicit-server execution require an explicit `confirmExecution=true` after a redacted review; auto-start imports require `confirmAutoConnect=true`. Stored secrets are not encrypted at rest; platform filesystem permissions/ACLs protect the local state directory. Child stderr remains available in diagnostic/status output, so secret-safe output handling remains an open item.
- P1: npm, PyPI, OCI, NuGet, and remote HTTP/SSE install plans are covered; Cargo and MCPB remain unsupported with actionable compatibility errors.
- P2: bounded reconnect attempts, exponential backoff with jitter, lifecycle serialization, and visible reconnect status are implemented. Repeated failure/flapping behavior still needs fault-injection regression tests.
- P3: HTTP sessions, child connections, capability pagination, tool/resource/prompt call concurrency, and Registry catalog entries have configurable limits and bounded cleanup behavior.
- P4: CI and support-matrix documentation are maintained alongside release validation.

Do not treat this ordering as a requirement to add every package type: each package family should be supported only after its install, update, integrity, and failure semantics are implemented and tested.
