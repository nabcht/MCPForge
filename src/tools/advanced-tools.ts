import fs from 'node:fs/promises';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { getOutboundPolicyForServer, type ConnectionPool } from '../manager/connection-pool.js';
import { buildInstallPlan, checkRuntimeBinary } from '../manager/installer.js';
import {
  extractSecretKey,
  isSecretRef,
  makeManagedSecretKey,
  persistEntrySecrets,
  redactServerConfigEntry,
  resolveSecretMap,
} from '../manager/secret-refs.js';
import { validateSecretKey, type SecretsStore } from '../manager/secrets-store.js';
import type { ServerConfigEntry, StateStore } from '../manager/state-store.js';
import type { RegistryCache } from '../registry/cache.js';
import type { RegistryClient } from '../registry/client.js';
import { isServerDeleted } from '../registry/schemas.js';
import { MCPForgeError, formatToolErrorResult, getErrorMessage } from '../utils/errors.js';
import { createComponentLogger, MCPFORGE_LOG_FILE } from '../utils/logger.js';
import { createPinnedFetch, type DnsLookupFn } from '../utils/network-policy.js';

const log = createComponentLogger('advanced-tools');

export interface AdvancedToolsDependencies {
  stateStore: StateStore;
  connectionPool: ConnectionPool;
  secretsStore: SecretsStore;
  client: RegistryClient;
  cache: RegistryCache;
  outboundLookupFn?: DnsLookupFn;
}

export interface ManageSecretsInput {
  action: 'set' | 'import_dotenv' | 'list' | 'delete' | 'bind';
  key?: string;
  value?: string;
  dotenvPath?: string;
  alias?: string;
  targetType?: 'env' | 'header';
  targetName?: string;
}

export async function executeManageSecrets(
  input: ManageSecretsInput,
  deps: AdvancedToolsDependencies
): Promise<Record<string, unknown>> {
  switch (input.action) {
    case 'set':
      if (!input.key || input.value === undefined) {
        throw new MCPForgeError('INVALID_INPUT', 'Secret "key" and "value" are required for set');
      }
      await deps.secretsStore.set(input.key, input.value);
      return { status: 'set', key: validateSecretKey(input.key) };
    case 'import_dotenv': {
      if (!input.dotenvPath) {
        throw new MCPForgeError('INVALID_INPUT', 'dotenvPath is required for import_dotenv');
      }
      const imported = await deps.secretsStore.importDotenv(input.dotenvPath);
      return { status: 'imported', count: imported.length, keys: imported };
    }
    case 'delete': {
      if (!input.key) throw new MCPForgeError('INVALID_INPUT', 'key is required for delete');
      const deleted = await deps.secretsStore.delete(input.key);
      return { status: deleted ? 'deleted' : 'not_found', key: validateSecretKey(input.key) };
    }
    case 'bind': {
      if (!input.key || !input.targetType || !input.targetName) {
        throw new MCPForgeError(
          'INVALID_INPUT',
          'key, targetType, and targetName are required for bind'
        );
      }
      const safeKey = validateSecretKey(input.key);
      await deps.secretsStore.bind(safeKey, {
        alias: input.alias,
        targetType: input.targetType,
        targetName: input.targetName,
      });
      if (input.alias) {
        const entry = await deps.stateStore.getServer(input.alias);
        if (entry) {
          const secretRef = `secret://${safeKey}`;
          if (input.targetType === 'env') {
            await deps.stateStore.updateBindings(input.alias, {
              envUpdates: { [input.targetName]: secretRef },
            });
          } else {
            await deps.stateStore.updateBindings(input.alias, {
              headerUpdates: { [input.targetName]: secretRef },
            });
          }
        }
      }
      return { status: 'bound', key: safeKey, alias: input.alias };
    }
    case 'list':
      return { status: 'ok', ...(await deps.secretsStore.list()) };
  }
}

export interface DiagnoseServerInput {
  alias?: string;
  serverName?: string;
  logLines?: number;
  probeEndpoint?: boolean;
}

export async function executeDiagnoseServer(
  input: DiagnoseServerInput,
  deps: AdvancedToolsDependencies
): Promise<Record<string, unknown>> {
  const logLines = Math.min(500, Math.max(1, input.logLines ?? 50));
  let resolvedAlias = input.alias;
  let config = resolvedAlias ? await deps.stateStore.getServer(resolvedAlias) : undefined;
  if (!config && input.serverName) {
    for (const [alias, entry] of Object.entries(await deps.stateStore.listServers())) {
      if (entry.registryName === input.serverName) {
        config = entry;
        resolvedAlias = alias;
        break;
      }
    }
  }
  if (!config && !input.serverName) {
    throw new MCPForgeError('INVALID_INPUT', 'alias or serverName is required');
  }

  const checks: Array<Record<string, unknown>> = [];
  if (config?.transport === 'stdio' && config.command) {
    const runtime = await checkRuntimeBinary(config.command);
    checks.push({ type: 'runtime', ...runtime });
  }
  if (config && config.transport !== 'stdio' && config.url) {
    if (input.probeEndpoint !== false) {
      try {
        const policy = getOutboundPolicyForServer(config, deps.outboundLookupFn);
        const safeFetch = createPinnedFetch(policy);
        const resolvedHeaders = resolvedAlias
          ? await resolveSecretMap(
              resolvedAlias,
              config.headers,
              'header',
              deps.secretsStore
            ).catch(() => undefined)
          : undefined;
        const response = await safeFetch(config.url, {
          method: 'GET',
          headers: resolvedHeaders,
          signal: AbortSignal.timeout(10_000),
        });
        await response.body?.cancel().catch(() => undefined);
        checks.push({
          type: 'endpoint',
          reachable: true,
          status: response.status,
          authChallenge: response.status === 401 || response.status === 403,
        });
      } catch (err) {
        checks.push({ type: 'endpoint', reachable: false, error: getErrorMessage(err) });
      }
    }
  }

  const missingValues: string[] = [];
  if (config) {
    const secretsSnapshot = await deps.secretsStore.load();
    const checkRecord = async (
      values: Record<string, string> | undefined,
      targetType: 'env' | 'header'
    ) => {
      for (const [name, value] of Object.entries(values ?? {})) {
        if (isSecretRef(value)) {
          const key = extractSecretKey(value);
          if (!key || !Object.prototype.hasOwnProperty.call(secretsSnapshot.secrets, key)) {
            missingValues.push(name);
          }
        } else if (!value) {
          const bound = resolvedAlias
            ? await deps.secretsStore.resolve(resolvedAlias, targetType, name)
            : undefined;
          if (!bound) {
            missingValues.push(name);
          }
        }
      }
    };
    await checkRecord(config.env, 'env');
    await checkRecord(config.headers, 'header');

    checks.push({
      type: 'bindings',
      envBound: Object.keys(config.env).length,
      headerBound: Object.keys(config.headers ?? {}).length,
      missingValues,
    });
  }

  let logTail: string[] = [];
  try {
    const content = await fs.readFile(MCPFORGE_LOG_FILE, 'utf8');
    logTail = content.split(/\r?\n/).filter(Boolean).slice(-logLines);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      log.warn({ err }, 'Could not read log tail');
    }
  }

  const live = resolvedAlias
    ? (await deps.connectionPool.getAllStatuses()).find((item) => item.alias === resolvedAlias)
    : undefined;
  const fixes: string[] = [];
  if (live?.status === 'degraded') {
    fixes.push(live.lastError ? `Resolve child error: ${live.lastError}` : 'Restart the server');
  }
  if (checks.some((check) => check.type === 'runtime' && check.available === false)) {
    fixes.push('Install or add the missing runtime to PATH');
  }
  if (checks.some((check) => check.authChallenge)) {
    fixes.push('Update the required Authorization header through MCPForge_manage_secrets');
  }
  if (missingValues.length > 0) {
    fixes.push(
      `Provide missing environment/header bindings before reconnecting: ${missingValues.join(', ')}`
    );
  }

  return {
    status: live?.status ?? (config ? 'configured' : 'candidate'),
    alias: resolvedAlias,
    serverName: input.serverName ?? config?.registryName,
    checks,
    stderrTail: live?.stderrTail ?? [],
    logTail,
    fixes,
  };
}

export interface UpgradeServerInput {
  alias: string;
  targetVersion?: string;
  dryRun?: boolean;
}

function buildUpgradedSecretRefsPreview(
  alias: string,
  entry: ServerConfigEntry,
  existing: ServerConfigEntry
): ServerConfigEntry {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(entry.env)) {
    if (isSecretRef(existing.env[name])) {
      env[name] = existing.env[name]!;
    } else if (isSecretRef(value)) {
      env[name] = value;
    } else if (value) {
      env[name] = `secret://${makeManagedSecretKey(alias, 'env', name)}`;
    } else {
      env[name] = '';
    }
  }

  let headers: Record<string, string> | undefined;
  if (entry.headers) {
    headers = {};
    for (const [name, value] of Object.entries(entry.headers)) {
      const existingRef = existing.headers?.[name];
      if (isSecretRef(existingRef)) {
        headers[name] = existingRef;
      } else if (isSecretRef(value)) {
        headers[name] = value;
      } else if (value) {
        headers[name] = `secret://${makeManagedSecretKey(alias, 'header', name)}`;
      } else {
        headers[name] = '';
      }
    }
  }

  return redactServerConfigEntry({
    ...entry,
    env,
    headers,
  });
}

export async function executeUpgradeServer(
  input: UpgradeServerInput,
  deps: AdvancedToolsDependencies
): Promise<Record<string, unknown>> {
  const existing = await deps.stateStore.getServer(input.alias);
  if (!existing?.registryName) {
    throw new MCPForgeError('NOT_FOUND', `Installed registry server "${input.alias}" not found`);
  }
  const targetVersion = input.targetVersion ?? 'latest';
  const inspected = await deps.client.inspectServer(existing.registryName, targetVersion);
  const record = inspected.record;
  if (isServerDeleted(record)) {
    throw new MCPForgeError('NOT_FOUND', `Server version "${targetVersion}" is deleted`);
  }

  const resolvedEnv =
    (await resolveSecretMap(input.alias, existing.env, 'env', deps.secretsStore)) ?? {};
  const resolvedHeaders =
    (await resolveSecretMap(input.alias, existing.headers, 'header', deps.secretsStore)) ?? {};

  const plan = await buildInstallPlan({
    alias: input.alias,
    record,
    env: resolvedEnv,
    headers: resolvedHeaders,
    args: existing.args,
    allowLoopback: existing.allowLoopback,
  });
  if (plan.status === 'missing_env') {
    return {
      status: 'action_required',
      missingEnvVars: plan.missingEnvVars,
      missingArguments: plan.missingArguments,
      message: plan.message,
    };
  }

  const isRemote = plan.entry.transport !== 'stdio';
  const candidateEntry: ServerConfigEntry = {
    ...plan.entry,
    autoConnect: existing.autoConnect,
    enabled: existing.enabled,
    ...(isRemote && existing.oauth ? { oauth: existing.oauth } : {}),
    ...(isRemote && existing.allowLoopback !== undefined
      ? { allowLoopback: existing.allowLoopback }
      : {}),
    ...(isRemote && existing.allowPrivateNetwork !== undefined
      ? { allowPrivateNetwork: existing.allowPrivateNetwork }
      : {}),
  };

  if (input.dryRun) {
    return {
      status: 'preview',
      alias: input.alias,
      fromVersion: existing.version,
      targetVersion: record.server.version,
      entryPreview: buildUpgradedSecretRefsPreview(input.alias, candidateEntry, existing),
    };
  }

  // Snapshot affected secret keys before mutating so rollback restores both config and secrets.
  const secretsSnapshot = await deps.secretsStore.load();
  const priorSecretValues = new Map<string, string | undefined>();
  const keysToTrack = new Set<string>();
  for (const name of Object.keys(candidateEntry.env)) {
    keysToTrack.add(makeManagedSecretKey(input.alias, 'env', name));
    const existingRef = existing.env[name];
    const refKey = existingRef ? extractSecretKey(existingRef) : undefined;
    if (refKey) keysToTrack.add(refKey);
  }
  for (const name of Object.keys(candidateEntry.headers ?? {})) {
    keysToTrack.add(makeManagedSecretKey(input.alias, 'header', name));
    const existingRef = existing.headers?.[name];
    const refKey = existingRef ? extractSecretKey(existingRef) : undefined;
    if (refKey) keysToTrack.add(refKey);
  }
  for (const key of keysToTrack) {
    priorSecretValues.set(
      key,
      Object.prototype.hasOwnProperty.call(secretsSnapshot.secrets, key)
        ? secretsSnapshot.secrets[key]
        : undefined
    );
  }

  // Preserve existing secret:// references where values match existing resolved values.
  const preRefEntry: ServerConfigEntry = {
    ...candidateEntry,
    env: Object.fromEntries(
      Object.entries(candidateEntry.env).map(([name, value]) => {
        const existingRef = existing.env[name];
        if (isSecretRef(existingRef) && resolvedEnv[name] === value) {
          return [name, existingRef];
        }
        return [name, value];
      })
    ),
    headers: candidateEntry.headers
      ? Object.fromEntries(
          Object.entries(candidateEntry.headers).map(([name, value]) => {
            const existingRef = existing.headers?.[name];
            if (isSecretRef(existingRef) && resolvedHeaders[name] === value) {
              return [name, existingRef];
            }
            return [name, value];
          })
        )
      : undefined,
  };

  const { entry: upgradedEntry } = await persistEntrySecrets(
    input.alias,
    preRefEntry,
    deps.secretsStore
  );
  const previous = { ...existing };
  const saved = await deps.stateStore.upsertServer(input.alias, upgradedEntry);
  try {
    const runtimeStatus = await deps.connectionPool.connectServer(input.alias, saved);
    return {
      status: 'upgraded',
      alias: input.alias,
      fromVersion: previous.version,
      targetVersion: record.server.version,
      counts: runtimeStatus.counts,
    };
  } catch (err) {
    await deps.stateStore.upsertServer(input.alias, previous);
    for (const [key, prevVal] of priorSecretValues.entries()) {
      if (prevVal === undefined) {
        await deps.secretsStore.delete(key).catch(() => undefined);
      } else {
        await deps.secretsStore.set(key, prevVal).catch(() => undefined);
      }
    }
    await deps.connectionPool.disconnectServer(input.alias).catch(() => undefined);
    await deps.connectionPool.connectServer(input.alias, previous).catch(() => undefined);
    throw new MCPForgeError(
      'CONNECTION_ERROR',
      `Upgrade failed; rolled back to ${previous.version ?? 'previous version'}: ${getErrorMessage(err)}`
    );
  }
}

export function registerAdvancedTools(mcpServer: McpServer, deps: AdvancedToolsDependencies): void {
  mcpServer.registerTool(
    'MCPForge_manage_secrets',
    {
      title: 'Manage MCPForge Secrets',
      description:
        'Store, import, list, delete, and bind secrets without exposing raw values in config.json.',
      inputSchema: {
        action: z.enum(['set', 'import_dotenv', 'list', 'delete', 'bind']),
        key: z.string().optional(),
        value: z.string().optional(),
        dotenvPath: z.string().optional(),
        alias: z.string().optional(),
        targetType: z.enum(['env', 'header']).optional(),
        targetName: z.string().optional(),
      },
    },
    async (args) => {
      try {
        const result = await executeManageSecrets(args, deps);
        return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
      } catch (err) {
        log.error({ err, action: args.action }, 'MCPForge_manage_secrets failed');
        return formatToolErrorResult(err, 'Failed to manage secrets');
      }
    }
  );

  mcpServer.registerTool(
    'MCPForge_diagnose_server',
    {
      title: 'Diagnose MCP Server',
      description:
        'Diagnose runtime, endpoint, environment binding, child stderr, and MCPForge log failures.',
      inputSchema: {
        alias: z.string().optional(),
        serverName: z.string().optional(),
        logLines: z.number().int().min(1).max(500).default(50),
        probeEndpoint: z.boolean().default(true),
      },
    },
    async (args) => {
      try {
        const result = await executeDiagnoseServer(args, deps);
        return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
      } catch (err) {
        log.error({ err, alias: args.alias, serverName: args.serverName }, 'Diagnose failed');
        return formatToolErrorResult(err, 'Failed to diagnose server');
      }
    }
  );

  mcpServer.registerTool(
    'MCPForge_upgrade_server',
    {
      title: 'Upgrade MCP Server',
      description:
        'Upgrade an installed registry server, verify startup, and automatically roll back on failure.',
      inputSchema: {
        alias: z.string().min(1),
        targetVersion: z.string().optional().default('latest'),
        dryRun: z.boolean().optional().default(false),
      },
    },
    async (args) => {
      try {
        const result = await executeUpgradeServer(args, deps);
        return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
      } catch (err) {
        log.error({ err, alias: args.alias }, 'Upgrade failed');
        return formatToolErrorResult(err, `Failed to upgrade server "${args.alias}"`);
      }
    }
  );
}
