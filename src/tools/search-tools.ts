import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { RegistryCache, type RegistryCacheStatus, type SyncResult } from '../registry/cache.js';
import { RegistryClient, canUseRemoteSearch } from '../registry/client.js';
import {
  inspectServerRecord,
  isServerDeleted,
  matchesTransportFilter,
  summarizeServerRecord,
  type ServerInspection,
  type ServerRecord,
  type ServerSummary,
  type TransportFilter,
} from '../registry/schemas.js';
import { formatToolErrorResult } from '../utils/errors.js';
import { createComponentLogger } from '../utils/logger.js';

const log = createComponentLogger('search-tools');

export interface SearchToolsDependencies {
  client: RegistryClient;
  cache: RegistryCache;
}

export type SyncCacheMode = 'none' | 'incremental' | 'full';

export interface SearchRegistryInput {
  query: string;
  limit?: number;
  transportFilter?: TransportFilter;
  syncCache?: SyncCacheMode;
}

export interface SearchRegistryOutput {
  query: string;
  searchMode: 'remote' | 'local-cache';
  count: number;
  servers: ServerSummary[];
  syncResult?: SyncResult;
  cacheStatus?: RegistryCacheStatus;
}

export interface InspectServerInput {
  serverName: string;
  version?: string;
}

export async function executeSearchRegistry(
  input: SearchRegistryInput,
  deps: SearchToolsDependencies
): Promise<SearchRegistryOutput> {
  const limit = input.limit ?? 15;
  const transportFilter: TransportFilter = input.transportFilter ?? 'all';
  const syncCache: SyncCacheMode = input.syncCache ?? 'none';

  let syncResult: SyncResult | undefined;
  if (syncCache !== 'none') {
    syncResult = await deps.cache.sync({ forceFull: syncCache === 'full' });
  }

  if (canUseRemoteSearch(input.query)) {
    const fetchLimit = transportFilter === 'all' ? limit : Math.min(100, Math.max(limit * 3, 30));
    const maxRemotePages = 20;
    const matchingByName = new Map<string, ServerRecord>();
    const seenCursors = new Set<string>();
    let cursor: string | undefined;
    let pagesFetched = 0;

    while (matchingByName.size < limit && pagesFetched < maxRemotePages) {
      const response = await deps.client.listServers({
        search: input.query.trim(),
        version: 'latest',
        limit: fetchLimit,
        cursor,
      });
      pagesFetched += 1;
      const records = response.servers ?? [];
      await deps.cache.upsert(records);

      for (const record of records) {
        if (!isServerDeleted(record) && matchesTransportFilter(record, transportFilter)) {
          matchingByName.set(record.server.name, record);
        } else {
          matchingByName.delete(record.server.name);
        }
      }

      const nextCursor = response.metadata.nextCursor;
      if (
        !nextCursor ||
        nextCursor === cursor ||
        seenCursors.has(nextCursor) ||
        records.length === 0
      ) {
        break;
      }
      seenCursors.add(nextCursor);
      cursor = nextCursor;
    }

    const filtered = [...matchingByName.values()].slice(0, limit).map(summarizeServerRecord);

    return {
      query: input.query,
      searchMode: 'remote',
      count: filtered.length,
      servers: filtered,
      ...(syncResult ? { syncResult, cacheStatus: await deps.cache.getStatus() } : {}),
    };
  }

  if (syncCache === 'none') {
    await deps.cache.ensureWarm();
  }
  const localMatches = await deps.cache.searchLocal(input.query, {
    limit,
    transportFilter,
  });

  const summaries = localMatches.map(summarizeServerRecord);
  return {
    query: input.query,
    searchMode: 'local-cache',
    count: summaries.length,
    servers: summaries,
    ...(syncResult ? { syncResult, cacheStatus: await deps.cache.getStatus() } : {}),
  };
}

export async function executeInspectServer(
  input: InspectServerInput,
  deps: SearchToolsDependencies
): Promise<ServerInspection> {
  const version = input.version ?? 'latest';
  const { record, fallbackVersion } = await deps.client.inspectServer(input.serverName, version);
  await deps.cache.upsert([record]);
  return inspectServerRecord(record, fallbackVersion);
}

export function registerSearchTools(mcpServer: McpServer, deps: SearchToolsDependencies): void {
  mcpServer.registerTool(
    'MCPForge_search_registry',
    {
      title: 'Search Official MCP Registry',
      description:
        'Search the Official MCP Registry for MCP servers by keyword and transport type. Queries with fewer than 3 characters after trimming surrounding whitespace automatically search the local cache.',
      inputSchema: {
        query: z
          .string()
          .default('')
          .describe(
            'Search keyword (e.g., "filesystem", "postgres", or short/empty query for local cache)'
          ),
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .default(15)
          .describe('Maximum number of server results to return (default: 15)'),
        transportFilter: z
          .enum(['stdio', 'http', 'all'])
          .optional()
          .describe('Optional filter by transport type: stdio, http, or all'),
        syncCache: z
          .enum(['none', 'incremental', 'full'])
          .default('none')
          .describe(
            'Optional cache synchronization before searching: "none" (default), "incremental" (?updated_since), or "full" (full-catalog cursor pagination into ~/.MCPForge/registry-cache.json)'
          ),
      },
    },
    async (args) => {
      try {
        const result = await executeSearchRegistry(
          {
            query: args.query,
            limit: args.limit,
            transportFilter: args.transportFilter,
            syncCache: args.syncCache,
          },
          deps
        );
        log.debug(
          { query: args.query, mode: result.searchMode, count: result.count },
          'Completed MCPForge_search_registry'
        );
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(result, null, 2),
            },
          ],
        };
      } catch (err) {
        log.error({ err, query: args.query }, 'MCPForge_search_registry failed');
        return formatToolErrorResult(err, 'Failed to search MCP Registry');
      }
    }
  );

  mcpServer.registerTool(
    'MCPForge_inspect_server',
    {
      title: 'Inspect MCP Server Manifest',
      description:
        'Fetch full installation manifest, package runtimes, arguments, required environment variables, and deprecation warnings for a server from the Official MCP Registry.',
      inputSchema: {
        serverName: z
          .string()
          .min(1)
          .describe(
            'Full registry server name (e.g., "io.github.modelcontextprotocol/server-everything")'
          ),
        version: z
          .string()
          .min(1)
          .default('latest')
          .describe('Server version or "latest" (default: "latest")'),
      },
    },
    async (args) => {
      try {
        const inspection = await executeInspectServer(
          {
            serverName: args.serverName,
            version: args.version,
          },
          deps
        );
        log.debug(
          { serverName: args.serverName, version: inspection.version, status: inspection.status },
          'Completed MCPForge_inspect_server'
        );
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(inspection, null, 2),
            },
          ],
        };
      } catch (err) {
        log.error({ err, serverName: args.serverName }, 'MCPForge_inspect_server failed');
        return formatToolErrorResult(err, `Failed to inspect server "${args.serverName}"`);
      }
    }
  );
}
