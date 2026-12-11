import fs from 'node:fs/promises';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { ConnectionPool } from '../manager/connection-pool.js';
import { validateServerAlias } from '../manager/installer.js';
import { getOAuthSecretKey } from '../manager/oauth-client-provider.js';
import {
  REDACTED_VALUE,
  extractSecretKey,
  isSecretRef,
  makeManagedSecretKey,
  redactServerConfigEntry,
} from '../manager/secret-refs.js';
import type { SecretsStore } from '../manager/secrets-store.js';
import {
  ServerConfigEntrySchema,
  type ServerConfigEntry,
  type StateStore,
} from '../manager/state-store.js';
import { MCPForgeError, formatToolErrorResult } from '../utils/errors.js';

export interface ConfigToolsDependencies {
  stateStore: StateStore;
  connectionPool: ConnectionPool;
  secretsStore: SecretsStore;
}

export interface ConfigBundle {
  format: 'MCPForge-config';
  version: 1;
  exportedAt: string;
  servers: Record<string, ServerConfigEntry>;
  missingSecretPlaceholders: string[];
}

function collectExportSecretPlaceholders(alias: string, entry: ServerConfigEntry): string[] {
  const keys: string[] = [];
  for (const [name, value] of Object.entries(entry.env)) {
    if (isSecretRef(value)) {
      const extracted = extractSecretKey(value);
      keys.push(extracted ?? makeManagedSecretKey(alias, 'env', name));
    } else {
      keys.push(makeManagedSecretKey(alias, 'env', name));
    }
  }
  for (const [name, value] of Object.entries(entry.headers ?? {})) {
    if (isSecretRef(value)) {
      const extracted = extractSecretKey(value);
      keys.push(extracted ?? makeManagedSecretKey(alias, 'header', name));
    } else {
      keys.push(makeManagedSecretKey(alias, 'header', name));
    }
  }
  if (entry.oauth) {
    keys.push(getOAuthSecretKey(alias));
  }
  return keys;
}

export async function executeExportConfig(
  _input: { includeCustomServers?: boolean },
  deps: ConfigToolsDependencies
): Promise<ConfigBundle> {
  const stored = await deps.stateStore.listServers();
  const servers = Object.fromEntries(
    Object.entries(stored).map(([alias, entry]) => [alias, redactServerConfigEntry(entry)])
  );
  const missingSecretPlaceholders = [
    ...new Set(
      Object.entries(stored).flatMap(([alias, entry]) =>
        collectExportSecretPlaceholders(alias, entry)
      )
    ),
  ];

  return {
    format: 'MCPForge-config',
    version: 1,
    exportedAt: new Date().toISOString(),
    servers,
    missingSecretPlaceholders,
  };
}

async function importCredentialMap(
  alias: string,
  incoming: Record<string, string>,
  existingValues: Record<string, string> | undefined,
  targetType: 'env' | 'header',
  secretsStore: SecretsStore
): Promise<Record<string, string>> {
  const result: Record<string, string> = {};
  for (const [name, value] of Object.entries(incoming)) {
    if (!value || value === REDACTED_VALUE) {
      // Preserve an existing secret reference if re-importing a redacted bundle over an existing alias.
      const prior = existingValues?.[name];
      if (isSecretRef(prior)) {
        result[name] = prior;
      } else {
        result[name] = '';
      }
    } else if (isSecretRef(value)) {
      result[name] = value;
    } else {
      const secretKey = makeManagedSecretKey(alias, targetType, name);
      await secretsStore.set(secretKey, value);
      await secretsStore.bind(secretKey, { alias, targetType, targetName: name });
      result[name] = `secret://${secretKey}`;
    }
  }
  return result;
}

export async function executeImportConfig(
  input: {
    bundleJson?: string;
    bundlePath?: string;
    autoConnect?: boolean;
    confirmAutoConnect?: boolean;
  },
  deps: ConfigToolsDependencies
): Promise<Record<string, unknown>> {
  if (!input.bundleJson && !input.bundlePath) {
    throw new MCPForgeError('INVALID_INPUT', 'bundleJson or bundlePath is required');
  }
  let text: string;
  if (input.bundleJson) {
    text = input.bundleJson;
  } else {
    try {
      text = await fs.readFile(input.bundlePath as string, 'utf8');
    } catch (err) {
      throw new MCPForgeError(
        'NOT_FOUND',
        `Could not read config bundle: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch (err) {
    throw new MCPForgeError(
      'INVALID_INPUT',
      `Invalid bundle JSON: ${err instanceof Error ? err.message : String(err)}`
    );
  }
  const bundleSchema = z.object({
    format: z.literal('MCPForge-config'),
    version: z.literal(1),
    exportedAt: z.string().optional(),
    servers: z.record(z.string(), z.unknown()),
  });
  const bundle = bundleSchema.safeParse(parsed);
  if (!bundle.success) {
    throw new MCPForgeError(
      'INVALID_INPUT',
      `Invalid MCPForge config bundle: ${bundle.error.message}`
    );
  }

  const autoConnectAliases = Object.entries(bundle.data.servers)
    .filter(([, rawEntry]) => {
      const importedAutoConnect =
        typeof rawEntry === 'object' &&
        rawEntry !== null &&
        'autoConnect' in rawEntry &&
        rawEntry.autoConnect === true;
      return input.autoConnect ?? importedAutoConnect;
    })
    .map(([alias]) => alias);
  if (autoConnectAliases.length > 0 && input.confirmAutoConnect !== true) {
    return {
      status: 'review_required',
      autoConnectAliases,
      message:
        'This import enables servers to execute automatically on MCPForge startup. Review and trust these entries, then retry with confirmAutoConnect=true.',
    };
  }

  const existingConfig = await deps.stateStore.load();
  const importedServers: Record<string, ServerConfigEntry> = {};
  const importedAliases: string[] = [];
  for (const [alias, rawEntry] of Object.entries(bundle.data.servers)) {
    const safeAlias = validateServerAlias(alias);
    const parsedEntry = ServerConfigEntrySchema.safeParse(rawEntry);
    if (!parsedEntry.success) {
      throw new MCPForgeError(
        'INVALID_INPUT',
        `Invalid server entry for "${alias}": ${parsedEntry.error.message}`
      );
    }
    const entry = parsedEntry.data;
    const priorEntry = existingConfig.servers[safeAlias];
    const env = await importCredentialMap(
      safeAlias,
      entry.env,
      priorEntry?.env,
      'env',
      deps.secretsStore
    );
    const headers = entry.headers
      ? await importCredentialMap(
          safeAlias,
          entry.headers,
          priorEntry?.headers,
          'header',
          deps.secretsStore
        )
      : undefined;

    importedServers[safeAlias] = {
      ...entry,
      env,
      headers,
      autoConnect: input.autoConnect ?? entry.autoConnect,
    };
    importedAliases.push(safeAlias);
  }

  await deps.stateStore.mergeServers(importedServers);
  const config = await deps.stateStore.load();
  const secretsSnapshot = await deps.secretsStore.load();

  const missingSet = new Set<string>();
  for (const [alias, entry] of Object.entries(config.servers)) {
    const checkCredentialMap = async (
      values: Record<string, string> | undefined,
      targetType: 'env' | 'header'
    ) => {
      for (const [name, value] of Object.entries(values ?? {})) {
        if (isSecretRef(value)) {
          const key = extractSecretKey(value) ?? makeManagedSecretKey(alias, targetType, name);
          if (!Object.prototype.hasOwnProperty.call(secretsSnapshot.secrets, key)) {
            missingSet.add(key);
          }
        } else if (value === '') {
          const bound = await deps.secretsStore.resolve(alias, targetType, name);
          if (bound === undefined) {
            missingSet.add(makeManagedSecretKey(alias, targetType, name));
          }
        }
      }
    };

    await checkCredentialMap(entry.env, 'env');
    await checkCredentialMap(entry.headers, 'header');

    if (entry.oauth) {
      const oauthKey = getOAuthSecretKey(alias);
      const raw = secretsSnapshot.secrets[oauthKey];
      if (!raw) {
        missingSet.add(oauthKey);
        continue;
      }
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(raw) as unknown;
      } catch (err) {
        throw new MCPForgeError(
          'INTERNAL_ERROR',
          `Invalid stored OAuth state for "${alias}": ${err instanceof Error ? err.message : String(err)}`
        );
      }
      const oauthState = z.object({ clientId: z.string() }).safeParse(parsedJson);
      if (!oauthState.success) {
        throw new MCPForgeError(
          'INTERNAL_ERROR',
          `Invalid stored OAuth state for "${alias}": ${oauthState.error.message}`
        );
      }
      if (oauthState.data.clientId !== entry.oauth.clientId) {
        missingSet.add(oauthKey);
      }
    }
  }

  return {
    status: 'imported',
    serversImported: importedAliases.length,
    missingSecretPlaceholders: [...missingSet],
  };
}

export function registerConfigTools(mcpServer: McpServer, deps: ConfigToolsDependencies): void {
  mcpServer.registerTool(
    'MCPForge_export_config',
    {
      title: 'Export MCPForge Config',
      description:
        'Export a portable secret-redacted bundle containing registered servers and required secret placeholders. OAuth tokens and client secrets remain local and are reported as missing placeholders.',
      inputSchema: {
        includeCustomServers: z
          .boolean()
          .optional()
          .default(false)
          .describe(
            'Compatibility option; custom-server generation is out of scope and explicit custom server entries are included in servers.'
          ),
      },
    },
    async (args) => {
      try {
        const bundle = await executeExportConfig(args, deps);
        return { content: [{ type: 'text', text: JSON.stringify(bundle, null, 2) }] };
      } catch (err) {
        return formatToolErrorResult(err, 'Failed to export MCPForge config');
      }
    }
  );

  mcpServer.registerTool(
    'MCPForge_import_config',
    {
      title: 'Import MCPForge Config',
      description:
        'Import a portable config bundle for Registry or explicit local/remote servers. Review and confirm any entries configured to auto-start with confirmAutoConnect=true.',
      inputSchema: {
        bundleJson: z.string().optional(),
        bundlePath: z.string().optional(),
        autoConnect: z.boolean().optional(),
        confirmAutoConnect: z
          .boolean()
          .optional()
          .describe(
            'Set true only after reviewing imported entries that will execute automatically on startup'
          ),
      },
    },
    async (args) => {
      try {
        const result = await executeImportConfig(args, deps);
        return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
      } catch (err) {
        return formatToolErrorResult(err, 'Failed to import MCPForge config');
      }
    }
  );
}
