import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { ConnectionPool, type ServerRuntimeStatus } from '../manager/connection-pool.js';
import {
  buildInstallPlan,
  validateServerAlias,
  type RuntimePreference,
} from '../manager/installer.js';
import { initializeOAuthClientState } from '../manager/oauth-client-provider.js';
import { isSecretRef, makeManagedSecretKey, persistEntrySecrets } from '../manager/secret-refs.js';
import type { SecretsStore } from '../manager/secrets-store.js';
import { OAuthConfigSchema, StateStore, type ServerConfigEntry } from '../manager/state-store.js';
import { RegistryCache } from '../registry/cache.js';
import { RegistryClient } from '../registry/client.js';
import { inspectServerRecord, type ServerRecord } from '../registry/schemas.js';
import { MCPForgeError, formatToolErrorResult } from '../utils/errors.js';
import { createComponentLogger } from '../utils/logger.js';

const log = createComponentLogger('lifecycle-tools');

export interface LifecycleToolsDependencies {
  client: RegistryClient;
  cache: RegistryCache;
  stateStore: StateStore;
  connectionPool: ConnectionPool;
  secretsStore: SecretsStore;
}

export interface InstallAndConnectInput {
  serverName: string;
  alias: string;
  confirmExecution?: boolean;
  args?: string[];
  env?: Record<string, string>;
  headers?: Record<string, string>;
  argumentValues?: Record<string, string>;
  runtimePreference?: RuntimePreference;
  allowLoopback?: boolean;
  oauth?: {
    clientId: string;
    clientSecret?: string;
    scopes?: string[];
    redirectPort?: number;
  };
}

export interface ManageServerInput {
  alias?: string;
  action: 'connect' | 'disconnect' | 'restart' | 'remove' | 'list';
  confirmExecution?: boolean;
  envUpdates?: Record<string, string>;
}

function redactExecutionArguments(args: readonly string[]): string[] {
  const sensitiveName = /(?:token|secret|password|passwd|api[-_]?key|authorization|credential)/i;
  const redacted: string[] = [];
  let redactNext = false;

  for (const arg of args) {
    if (redactNext) {
      redacted.push('***REDACTED***');
      redactNext = false;
      continue;
    }
    const equalsIndex = arg.indexOf('=');
    const name = equalsIndex >= 0 ? arg.slice(0, equalsIndex) : arg;
    if (sensitiveName.test(name)) {
      if (equalsIndex >= 0) {
        redacted.push(`${name}=***REDACTED***`);
      } else {
        redacted.push(arg);
        redactNext = true;
      }
      continue;
    }
    redacted.push(arg);
  }
  return redacted;
}

function redactUrlCredentials(rawUrl: string | undefined): string | undefined {
  if (!rawUrl) return undefined;
  try {
    const url = new URL(rawUrl);
    if (url.username || url.password) {
      url.username = 'REDACTED';
      url.password = 'REDACTED';
    }
    return url.toString();
  } catch {
    return '[invalid URL]';
  }
}

async function resolveRegistryManifest(
  serverName: string,
  client: RegistryClient,
  cache: RegistryCache
): Promise<{ record: ServerRecord; warning?: string }> {
  try {
    const { record, fallbackVersion } = await client.inspectServer(serverName, 'latest');
    await cache.upsert([record]);
    const inspected = inspectServerRecord(record, fallbackVersion);
    return { record, warning: inspected.warning };
  } catch (err) {
    const cached = await cache.get(serverName);
    if (cached) {
      log.warn({ serverName, err }, 'Registry lookup failed; using cached manifest');
      return { record: cached, warning: inspectServerRecord(cached).warning };
    }
    throw err;
  }
}

export async function executeInstallAndConnect(
  input: InstallAndConnectInput,
  deps: LifecycleToolsDependencies
): Promise<Record<string, unknown>> {
  const alias = validateServerAlias(input.alias);
  const { record, warning } = await resolveRegistryManifest(
    input.serverName,
    deps.client,
    deps.cache
  );

  const resolvedEnv = { ...(input.env ?? {}) };
  for (const pkg of record.server.packages ?? []) {
    for (const envSpec of pkg.environmentVariables ?? []) {
      if (resolvedEnv[envSpec.name] === undefined) {
        const secret = await deps.secretsStore.resolve(alias, 'env', envSpec.name);
        if (secret !== undefined) resolvedEnv[envSpec.name] = secret;
      }
    }
  }

  const resolvedHeaders = { ...(input.headers ?? {}) };
  for (const remote of record.server.remotes ?? []) {
    for (const headerSpec of remote.headers ?? []) {
      if (
        resolvedHeaders[headerSpec.name] === undefined &&
        resolvedEnv[headerSpec.name] === undefined
      ) {
        const secret = await deps.secretsStore.resolve(alias, 'header', headerSpec.name);
        if (secret !== undefined) resolvedHeaders[headerSpec.name] = secret;
      }
    }
  }

  const plan = await buildInstallPlan({
    alias,
    record,
    args: input.args,
    env: resolvedEnv,
    headers: resolvedHeaders,
    argumentValues: input.argumentValues,
    runtimePreference: input.runtimePreference,
    allowLoopback: input.allowLoopback,
  });

  if (plan.status === 'missing_env') {
    return {
      status: 'action_required',
      reason: 'missing_env_vars',
      alias,
      serverName: record.server.name,
      missingEnvVars: plan.missingEnvVars,
      missingArguments: plan.missingArguments,
      message: plan.message,
    };
  }

  if (input.confirmExecution !== true) {
    return {
      status: 'review_required',
      alias,
      serverName: record.server.name,
      version: record.server.version,
      selectedRuntime: plan.status === 'ready' ? plan.selectedRuntime : undefined,
      resolvedSource:
        plan.status === 'ready'
          ? plan.entry.source === 'registry'
            ? plan.entry.registryName
            : plan.entry.url
          : record.server.name,
      resolvedExecutable: plan.status === 'ready' ? plan.entry.command : undefined,
      resolvedArguments:
        plan.status === 'ready' ? redactExecutionArguments(plan.entry.args ?? []) : undefined,
      resolvedEnvironmentNames: plan.status === 'ready' ? Object.keys(plan.entry.env ?? {}) : [],
      transport: plan.status === 'ready' ? plan.entry.transport : undefined,
      warning,
      message:
        'Review the resolved executable, source, arguments, environment names, and transport. Set confirmExecution=true to execute this server.',
    };
  }

  if (input.oauth && plan.entry.transport === 'stdio') {
    throw new MCPForgeError('INVALID_INPUT', 'OAuth is only available for remote MCP servers');
  }
  const existingEntry = await deps.stateStore.getServer(alias);
  const oauthConfig = input.oauth ? OAuthConfigSchema.parse(input.oauth) : existingEntry?.oauth;
  const unsavedEntry: ServerConfigEntry = {
    ...plan.entry,
    ...(oauthConfig ? { oauth: oauthConfig } : {}),
  };
  const { entry: migratedEntry } = await persistEntrySecrets(
    alias,
    unsavedEntry,
    deps.secretsStore
  );
  const savedEntry = await deps.stateStore.upsertServer(alias, migratedEntry);
  if (savedEntry.oauth) {
    await initializeOAuthClientState(
      deps.secretsStore,
      alias,
      savedEntry.oauth.clientId,
      input.oauth?.clientSecret
    );
  }
  const runtimeStatus = await deps.connectionPool.connectServer(alias, savedEntry);

  if (runtimeStatus.status === 'authorization_required') {
    return {
      status: 'authorization_required',
      alias,
      serverName: record.server.name,
      authorizationUrl: runtimeStatus.authorizationUrl,
      redirectUri: runtimeStatus.redirectUri,
      message:
        'Open the authorization URL in a browser and complete sign-in. MCPForge will finish the connection when the browser returns to the loopback redirect URI.',
      warning,
    };
  }

  return {
    status: 'connected',
    alias,
    serverName: record.server.name,
    version: record.server.version,
    runtime: plan.selectedRuntime,
    transport: runtimeStatus.transport,
    counts: runtimeStatus.counts,
    warning,
  };
}

export async function executeManageServer(
  input: ManageServerInput,
  deps: LifecycleToolsDependencies
): Promise<Record<string, unknown>> {
  if (input.action === 'list') {
    const all = await deps.connectionPool.getAllStatuses();
    const filtered = input.alias ? all.filter((item) => item.alias === input.alias) : all;
    return {
      count: filtered.length,
      servers: filtered,
    };
  }

  if (!input.alias || input.alias.trim().length === 0) {
    throw new MCPForgeError(
      'INVALID_INPUT',
      `Parameter "alias" is required for action "${input.action}"`
    );
  }
  const alias = input.alias.trim();

  if (
    (input.action === 'connect' || input.action === 'restart') &&
    input.confirmExecution !== true
  ) {
    const entry = await deps.stateStore.getServer(alias);
    if (!entry) {
      throw new MCPForgeError('NOT_FOUND', `Installed server "${alias}" not found`);
    }
    return {
      status: 'review_required',
      action: input.action,
      alias,
      source: entry.source,
      registryName: entry.registryName,
      version: entry.version,
      transport: entry.transport,
      executable: entry.command,
      arguments: redactExecutionArguments(entry.args ?? []),
      remoteUrl: redactUrlCredentials(entry.url),
      environmentNames: Object.keys(entry.env ?? {}),
      headerNames: Object.keys(entry.headers ?? {}),
      allowLoopback: Boolean(entry.allowLoopback),
      allowPrivateNetwork: Boolean(entry.allowPrivateNetwork),
      message:
        'Review this local command or remote endpoint and its trust/network implications. Set confirmExecution=true to proceed.',
    };
  }

  if (input.envUpdates && input.action !== 'remove') {
    const secretRefs: Record<string, string> = {};
    for (const [name, value] of Object.entries(input.envUpdates)) {
      if (isSecretRef(value)) {
        secretRefs[name] = value;
        continue;
      }
      if (!value) {
        secretRefs[name] = '';
        continue;
      }
      const key = makeManagedSecretKey(alias, 'env', name);
      await deps.secretsStore.set(key, value);
      await deps.secretsStore.bind(key, { alias, targetType: 'env', targetName: name });
      secretRefs[name] = `secret://${key}`;
    }
    await deps.stateStore.updateEnv(alias, secretRefs);
  }

  switch (input.action) {
    case 'connect': {
      const status: ServerRuntimeStatus = await deps.connectionPool.connectServer(alias);
      return {
        action: 'connect',
        server: status,
        ...(status.status === 'authorization_required'
          ? {
              message:
                'Open authorizationUrl in a browser and complete sign-in. MCPForge will reconnect after the loopback callback.',
            }
          : {}),
      };
    }
    case 'disconnect': {
      const status = await deps.connectionPool.disconnectServer(alias);
      if (!status) {
        throw new MCPForgeError('NOT_FOUND', `Installed server "${alias}" not found`);
      }
      return { action: 'disconnect', server: status };
    }
    case 'restart': {
      const status = await deps.connectionPool.restartServer(alias);
      return { action: 'restart', server: status };
    }
    case 'remove': {
      const removed = await deps.connectionPool.removeServer(alias);
      if (!removed) {
        throw new MCPForgeError('NOT_FOUND', `Installed server "${alias}" not found`);
      }
      return { action: 'remove', alias, removed: true };
    }
  }
}

export function registerLifecycleTools(
  mcpServer: McpServer,
  deps: LifecycleToolsDependencies
): void {
  mcpServer.registerTool(
    'MCPForge_install_and_connect',
    {
      title: 'Install and Connect MCP Server',
      description:
        'Review an MCP server install plan first; set confirmExecution=true only after reviewing the source, command, arguments, and environment names to install and connect it. Optionally authorize a pre-registered OAuth client for a remote server.',
      inputSchema: {
        serverName: z
          .string()
          .min(1)
          .describe('Registry server name (e.g., "io.github.modelcontextprotocol/server-memory")'),
        alias: z
          .string()
          .min(1)
          .max(32)
          .describe('Short local alias used as the tool namespace prefix (e.g., "memory")'),
        confirmExecution: z
          .boolean()
          .optional()
          .describe(
            'Set true only after reviewing the resolved source, executable, arguments, environment, and network/privilege implications'
          ),
        args: z
          .array(z.string())
          .optional()
          .describe('Optional additional command-line arguments passed to the server'),
        env: z
          .record(z.string(), z.string())
          .optional()
          .describe('Environment variables or secrets required by the server'),
        headers: z
          .record(z.string(), z.string())
          .optional()
          .describe('Optional HTTP headers for remote Streamable HTTP/SSE servers'),
        argumentValues: z
          .record(z.string(), z.string())
          .optional()
          .describe('Structured values for required manifest arguments and variables'),
        runtimePreference: z
          .enum(['npm', 'pypi', 'oci', 'remote', 'nuget', 'cargo'])
          .optional()
          .describe('Preferred package runtime or remote transport'),
        allowLoopback: z
          .boolean()
          .optional()
          .describe(
            'Explicitly allow connecting a Registry-provided remote server to a loopback address for local development (default: false)'
          ),
        oauth: z
          .object({
            clientId: z.string().min(1).describe('OAuth client ID registered with the MCP server'),
            clientSecret: z
              .string()
              .min(1)
              .optional()
              .describe('Optional OAuth client secret, stored only in the local secrets file'),
            scopes: z.array(z.string()).optional().describe('OAuth scopes to request'),
            redirectPort: z
              .number()
              .int()
              .min(1024)
              .max(65535)
              .optional()
              .describe(
                'Loopback callback port; register http://127.0.0.1:<port>/oauth/callback with the provider (default 38127)'
              ),
          })
          .optional()
          .describe('Optional pre-registered OAuth client for remote HTTP/SSE servers'),
      },
    },
    async (args) => {
      try {
        const result = await executeInstallAndConnect(
          {
            serverName: args.serverName,
            alias: args.alias,
            confirmExecution: args.confirmExecution,
            args: args.args,
            env: args.env,
            headers: args.headers,
            argumentValues: args.argumentValues,
            runtimePreference: args.runtimePreference,
            allowLoopback: args.allowLoopback,
            oauth: args.oauth,
          },
          deps
        );
        return {
          content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
        };
      } catch (err) {
        log.error(
          { err, serverName: args.serverName, alias: args.alias },
          'MCPForge_install_and_connect failed'
        );
        return formatToolErrorResult(err, `Failed to install "${args.serverName}"`);
      }
    }
  );

  mcpServer.registerTool(
    'MCPForge_manage_server',
    {
      title: 'Manage Installed MCP Servers',
      description:
        'Manage installed MCP servers: review commands/endpoints before connect or restart and confirm with confirmExecution=true; disconnect, remove, update environment variables, or list health statuses. OAuth connect actions return an authorization URL when sign-in is required.',
      inputSchema: {
        alias: z
          .string()
          .optional()
          .describe(
            'Alias of the installed server (required for connect, disconnect, restart, remove)'
          ),
        action: z
          .enum(['connect', 'disconnect', 'restart', 'remove', 'list'])
          .describe('Lifecycle action to perform'),
        confirmExecution: z
          .boolean()
          .optional()
          .describe(
            'Set true only after reviewing the local command or remote endpoint and its trust/network implications'
          ),
        envUpdates: z
          .record(z.string(), z.string())
          .optional()
          .describe('Optional environment variable updates to apply before connecting/restarting'),
      },
    },
    async (args) => {
      try {
        const result = await executeManageServer(
          {
            alias: args.alias,
            action: args.action,
            confirmExecution: args.confirmExecution,
            envUpdates: args.envUpdates,
          },
          deps
        );
        return {
          content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
        };
      } catch (err) {
        log.error({ err, alias: args.alias, action: args.action }, 'MCPForge_manage_server failed');
        return formatToolErrorResult(err, `Failed to ${args.action} server`);
      }
    }
  );
}
