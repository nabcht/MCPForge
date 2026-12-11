import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, describe, expect, it } from 'vitest';
import { RegistryCache } from '../src/registry/cache.js';
import { RegistryClient, canUseRemoteSearch } from '../src/registry/client.js';
import {
  OFFICIAL_REGISTRY_META_KEY,
  inspectServerRecord,
  type ServerRecord,
} from '../src/registry/schemas.js';
import { MCPForgeServer } from '../src/server/MCPForge-server.js';
import { executeInspectServer, executeSearchRegistry } from '../src/tools/search-tools.js';
import { RUN_INTEGRATION_TESTS } from './test-flags.js';

const tempDirs: string[] = [];

async function makeTempCachePath(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mcpforge-registry-test-'));
  tempDirs.push(dir);
  return path.join(dir, 'registry-cache.json');
}

function buildRecord(overrides: {
  name: string;
  version?: string;
  description?: string;
  status?: 'active' | 'deprecated' | 'deleted';
  statusMessage?: string;
  isLatest?: boolean;
  npmPackage?: string;
  remoteUrl?: string;
  requiredEnv?: string[];
}): ServerRecord {
  const version = overrides.version ?? '1.0.0';
  const status = overrides.status ?? 'active';
  return {
    server: {
      $schema: 'https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json',
      name: overrides.name,
      description: overrides.description ?? `Description for ${overrides.name}`,
      version,
      packages: overrides.npmPackage
        ? [
            {
              registryType: 'npm',
              identifier: overrides.npmPackage,
              version,
              transport: { type: 'stdio' },
              environmentVariables: (overrides.requiredEnv ?? []).map((envName) => ({
                name: envName,
                isRequired: true,
                isSecret: true,
                description: `Secret ${envName}`,
              })),
            },
          ]
        : undefined,
      remotes: overrides.remoteUrl
        ? [
            {
              type: 'streamable-http',
              url: overrides.remoteUrl,
            },
          ]
        : undefined,
    },
    _meta: {
      [OFFICIAL_REGISTRY_META_KEY]: {
        status,
        statusChangedAt: '2026-11-01T00:00:00Z',
        publishedAt: '2026-11-01T00:00:00Z',
        updatedAt: '2026-11-01T00:00:00Z',
        isLatest: overrides.isLatest ?? true,
        statusMessage: overrides.statusMessage,
      },
    },
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe('Milestone 2: Official MCP Registry Client & Local Cache', () => {
  it('prunes the least recently refreshed cache entries first', async () => {
    const cache = new RegistryCache({ cachePath: await makeTempCachePath(), maxEntries: 2 });
    const first = buildRecord({ name: 'io.github.example/first' });
    const second = buildRecord({ name: 'io.github.example/second' });
    const third = buildRecord({ name: 'io.github.example/third' });

    await cache.upsert([first, second]);
    await cache.upsert([buildRecord({ name: first.server.name, version: '2.0.0' })]);
    await cache.upsert([third]);

    const snapshot = await cache.load();
    expect(Object.keys(snapshot.servers)).toEqual([first.server.name, third.server.name]);
    expect(snapshot.servers[first.server.name]?.server.version).toBe('2.0.0');
  });

  it('URL-encodes server names containing slashes such as io.modelcontextprotocol/everything', async () => {
    const requestedUrls: string[] = [];
    const everythingRecord = buildRecord({
      name: 'io.modelcontextprotocol/everything',
      version: '2.4.0',
      npmPackage: '@modelcontextprotocol/server-everything',
    });

    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      requestedUrls.push(url);
      return jsonResponse(everythingRecord);
    };

    const client = new RegistryClient({ fetchFn: mockFetch });
    const record = await client.getServerVersion('io.modelcontextprotocol/everything', 'latest');

    expect(requestedUrls).toEqual([
      'https://registry.modelcontextprotocol.io/v0.1/servers/io.modelcontextprotocol%2Feverything/versions/latest',
    ]);
    expect(record.server.name).toBe('io.modelcontextprotocol/everything');
    expect(record.server.version).toBe('2.4.0');
  });

  it('enforces the >= 3 non-whitespace character search rule and falls back to local cache for short queries', async () => {
    expect(canUseRemoteSearch('')).toBe(false);
    expect(canUseRemoteSearch('db')).toBe(false);
    expect(canUseRemoteSearch(' a b ')).toBe(true);
    expect(canUseRemoteSearch('git')).toBe(true);
    expect(canUseRemoteSearch('  sql ')).toBe(true);
    expect(canUseRemoteSearch('😀ab')).toBe(true);

    const requestedUrls: string[] = [];
    const pgRecord = buildRecord({
      name: 'io.github.example/pg-db',
      description: 'PostgreSQL DB tools',
      npmPackage: '@example/pg-db',
      requiredEnv: ['DATABASE_URL'],
    });
    const weatherRecord = buildRecord({
      name: 'io.github.example/weather',
      description: 'Weather forecasts',
      remoteUrl: 'https://weather.example.com/mcp',
    });

    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      requestedUrls.push(url);
      return jsonResponse({
        servers: [pgRecord, weatherRecord],
        metadata: { count: 2 },
      });
    };

    const cachePath = await makeTempCachePath();
    const client = new RegistryClient({ fetchFn: mockFetch });
    const cache = new RegistryCache({ cachePath, client });

    // Short query (< 3 characters after trimming): must omit `search=` and filter locally.
    const shortResult = await executeSearchRegistry(
      { query: 'db', limit: 10, transportFilter: 'all' },
      { client, cache }
    );

    expect(requestedUrls).toHaveLength(1);
    expect(requestedUrls[0]).not.toContain('search=');
    expect(shortResult.searchMode).toBe('local-cache');
    expect(shortResult.count).toBe(1);
    expect(shortResult.servers[0]?.name).toBe('io.github.example/pg-db');
    expect(shortResult.servers[0]?.requiredEnvVars).toEqual(['DATABASE_URL']);

    // Query with at least 3 characters after trimming searches remotely.
    const remoteResult = await executeSearchRegistry(
      { query: 'weather', limit: 10, transportFilter: 'http' },
      { client, cache }
    );
    expect(requestedUrls[1]).toContain('search=weather');
    expect(remoteResult.searchMode).toBe('remote');
    expect(remoteResult.servers.map((s) => s.name)).toEqual(['io.github.example/weather']);
  });

  it('detects deprecated servers and discovers non-deprecated fallback versions', async () => {
    const requestedUrls: string[] = [];
    const deprecatedLatest = buildRecord({
      name: 'io.github.example/legacy-mcp',
      version: '2.0.0',
      status: 'deprecated',
      statusMessage: 'Use 1.9.0 or migrate to new-mcp',
      isLatest: true,
      npmPackage: '@example/legacy-mcp',
    });
    const activeFallback = buildRecord({
      name: 'io.github.example/legacy-mcp',
      version: '1.9.0',
      status: 'active',
      isLatest: false,
      npmPackage: '@example/legacy-mcp',
    });

    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      requestedUrls.push(url);
      if (url.endsWith('/versions/latest')) {
        return jsonResponse(deprecatedLatest);
      }
      if (url.endsWith('/versions')) {
        return jsonResponse({
          servers: [deprecatedLatest],
          metadata: { count: 2, nextCursor: 'versions-page-2' },
        });
      }
      if (url.endsWith('/versions?cursor=versions-page-2')) {
        return jsonResponse({
          servers: [activeFallback],
          metadata: { count: 2 },
        });
      }
      return jsonResponse({ error: 'unexpected url' }, 404);
    };

    const cachePath = await makeTempCachePath();
    const client = new RegistryClient({ fetchFn: mockFetch });
    const cache = new RegistryCache({ cachePath, client });

    const inspection = await executeInspectServer(
      { serverName: 'io.github.example/legacy-mcp', version: 'latest' },
      { client, cache }
    );

    expect(inspection.status).toBe('deprecated');
    expect(inspection.isDeprecated).toBe(true);
    expect(inspection.fallbackVersionSuggested).toBe('1.9.0');
    expect(inspection.warning).toContain('deprecated');
    expect(inspection.warning).toContain('1.9.0');
    expect(requestedUrls).toContain(
      'https://registry.modelcontextprotocol.io/v0.1/servers/io.github.example%2Flegacy-mcp/versions?cursor=versions-page-2'
    );
  });

  it('continues remote searches across pages until transport-filtered results are found', async () => {
    const requestedUrls: string[] = [];
    const stdioRecord = buildRecord({
      name: 'io.github.example/database-local',
      description: 'Database local tools',
      npmPackage: 'database-local',
    });
    const remoteRecord = buildRecord({
      name: 'io.github.example/database-hosted',
      description: 'Hosted database tools',
      remoteUrl: 'https://database.example.com/mcp',
    });

    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      requestedUrls.push(url);
      if (url.includes('cursor=next-page')) {
        return jsonResponse({ servers: [remoteRecord], metadata: { count: 2 } });
      }
      return jsonResponse({
        servers: [stdioRecord],
        metadata: { count: 2, nextCursor: 'next-page' },
      });
    };
    const cachePath = await makeTempCachePath();
    const client = new RegistryClient({ fetchFn: mockFetch });
    const cache = new RegistryCache({ cachePath, client });

    const result = await executeSearchRegistry(
      { query: 'database', limit: 1, transportFilter: 'http' },
      { client, cache }
    );

    expect(result.servers.map((server) => server.name)).toEqual([
      'io.github.example/database-hosted',
    ]);
    expect(requestedUrls).toHaveLength(2);
    expect(requestedUrls[1]).toContain('cursor=next-page');
    expect(await cache.get('io.github.example/database-local')).toBeDefined();
    expect(await cache.get('io.github.example/database-hosted')).toBeDefined();
  });

  it('performs incremental updated_since sync and prunes deleted servers from cache', async () => {
    const requestedUrls: string[] = [];
    let callIndex = 0;

    const s1 = buildRecord({ name: 'io.github.example/one', npmPackage: 'one-mcp' });
    const s2 = buildRecord({ name: 'io.github.example/two', npmPackage: 'two-mcp' });
    const s1Deleted = buildRecord({ name: 'io.github.example/one', status: 'deleted' });

    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      requestedUrls.push(url);
      callIndex += 1;

      if (callIndex === 1) {
        return jsonResponse({
          servers: [s1],
          metadata: { count: 1, nextCursor: 'cursor-1' },
        });
      }
      if (callIndex === 2) {
        return jsonResponse({
          servers: [s2],
          metadata: { count: 1 },
        });
      }
      return jsonResponse({
        servers: [s1Deleted],
        metadata: { count: 1 },
      });
    };

    const cachePath = await makeTempCachePath();
    const client = new RegistryClient({ fetchFn: mockFetch });
    const cache = new RegistryCache({ cachePath, client });

    const firstSync = await cache.sync();
    expect(firstSync.incremental).toBe(false);
    expect(firstSync.totalCached).toBe(2);
    expect(requestedUrls[1]).toContain('cursor=cursor-1');

    const secondSync = await cache.sync();
    expect(secondSync.incremental).toBe(true);
    expect(secondSync.totalCached).toBe(1);
    expect(requestedUrls[2]).toContain('updated_since=');
    expect(await cache.get('io.github.example/one')).toBeUndefined();
    expect(await cache.get('io.github.example/two')).toBeDefined();
  });

  it('coordinates concurrent cache writes across instances without losing updates during sync', async () => {
    const cachePath = await makeTempCachePath();
    const first = new RegistryCache({ cachePath });
    const second = new RegistryCache({ cachePath });
    const firstRecord = buildRecord({
      name: 'io.github.example/concurrent-one',
      npmPackage: 'concurrent-one',
    });
    const secondRecord = buildRecord({
      name: 'io.github.example/concurrent-two',
      npmPackage: 'concurrent-two',
    });

    await Promise.all([first.upsert([firstRecord]), second.upsert([secondRecord])]);

    const afterConcurrentUpserts = new RegistryCache({ cachePath });
    await expect(afterConcurrentUpserts.get(firstRecord.server.name)).resolves.toBeDefined();
    await expect(afterConcurrentUpserts.get(secondRecord.server.name)).resolves.toBeDefined();

    const syncRecord = buildRecord({
      name: 'io.github.example/sync-result',
      npmPackage: 'sync-result',
    });
    const concurrentRecord = buildRecord({
      name: 'io.github.example/during-sync',
      npmPackage: 'during-sync',
    });
    let markFetchStarted!: () => void;
    let releaseFetch!: () => void;
    const fetchStarted = new Promise<void>((resolve) => {
      markFetchStarted = resolve;
    });
    const fetchGate = new Promise<void>((resolve) => {
      releaseFetch = resolve;
    });
    const client = new RegistryClient({
      fetchFn: async () => {
        markFetchStarted();
        await fetchGate;
        return jsonResponse({ servers: [syncRecord], metadata: { count: 1 } });
      },
    });
    const syncingCache = new RegistryCache({ cachePath, client });
    const concurrentWriter = new RegistryCache({ cachePath });
    const syncPromise = syncingCache.sync();

    await fetchStarted;
    await concurrentWriter.upsert([concurrentRecord]);
    releaseFetch();
    await syncPromise;

    const reloaded = new RegistryCache({ cachePath });
    await expect(reloaded.get(syncRecord.server.name)).resolves.toBeDefined();
    await expect(reloaded.get(concurrentRecord.server.name)).resolves.toBeDefined();
  });

  it.runIf(RUN_INTEGRATION_TESTS)(
    'exposes MCPForge_search_registry and MCPForge_inspect_server against the live Official MCP Registry',
    async () => {
      const cachePath = await makeTempCachePath();
      const client = new RegistryClient();
      const cache = new RegistryCache({ cachePath, client });
      const server = new MCPForgeServer({ registryClient: client, registryCache: cache });

      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      const mcpClient = new Client({ name: 'vitest-mcp-client', version: '1.0.0' });

      await server.connect(serverTransport);
      await mcpClient.connect(clientTransport);

      try {
        const listedTools = await mcpClient.listTools();
        const toolNames = listedTools.tools.map((t) => t.name);
        expect(toolNames).toContain('MCPForge_search_registry');
        expect(toolNames).toContain('MCPForge_inspect_server');

        const searchRes = await mcpClient.callTool({
          name: 'MCPForge_search_registry',
          arguments: { query: 'everything', limit: 5 },
        });
        expect(searchRes.isError).toBeFalsy();
        const searchText = searchRes.content[0]?.type === 'text' ? searchRes.content[0].text : '';
        const searchPayload = JSON.parse(searchText) as {
          searchMode: string;
          count: number;
          servers: Array<{ name: string }>;
        };
        expect(searchPayload.searchMode).toBe('remote');
        expect(searchPayload.count).toBeGreaterThan(0);

        const inspectRes = await mcpClient.callTool({
          name: 'MCPForge_inspect_server',
          arguments: {
            serverName: 'io.github.modelcontextprotocol/server-everything',
            version: 'latest',
          },
        });
        expect(inspectRes.isError).toBeFalsy();
        const inspectText =
          inspectRes.content[0]?.type === 'text' ? inspectRes.content[0].text : '';
        const inspected = JSON.parse(inspectText) as ReturnType<typeof inspectServerRecord>;
        expect(inspected.name).toBe('io.github.modelcontextprotocol/server-everything');
        expect(inspected.packages[0]?.registryType).toBe('npm');
        expect(inspected.packages[0]?.suggestedCommand).toContain(
          'npx -y @modelcontextprotocol/server-everything@'
        );
      } finally {
        await mcpClient.close();
        await server.close();
      }
    },
    20_000
  );

  it('retries HTTP 429/503 responses safely and executes full-catalog sync with progress and persistence', async () => {
    let callCount = 0;
    const p1 = buildRecord({ name: 'io.github.example/page-one', npmPackage: 'p1-pkg' });
    const p2 = buildRecord({ name: 'io.github.example/page-two', npmPackage: 'p2-pkg' });
    const p3 = buildRecord({
      name: 'io.github.example/page-three-db',
      description: 'Page 3 database server',
      npmPackage: 'p3-pkg',
    });

    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      callCount += 1;

      if (callCount === 1) {
        return new Response('rate limited', {
          status: 429,
          headers: { 'Retry-After': '0' },
        });
      }
      if (callCount === 2) {
        return jsonResponse({
          servers: [p1],
          metadata: { count: 1, nextCursor: 'cur-2' },
        });
      }
      if (url.includes('cursor=cur-2') && callCount === 3) {
        return new Response('temporary outage', { status: 503 });
      }
      if (url.includes('cursor=cur-2')) {
        return jsonResponse({
          servers: [p2],
          metadata: { count: 1, nextCursor: 'cur-3' },
        });
      }
      if (url.includes('cursor=cur-3')) {
        return jsonResponse({
          servers: [p3],
          metadata: { count: 1 },
        });
      }
      return jsonResponse({ servers: [], metadata: { count: 0 } });
    };

    const cachePath = await makeTempCachePath();
    const client = new RegistryClient({
      fetchFn: mockFetch,
      maxRetries: 2,
      retryBaseDelayMs: 1,
    });
    const cache = new RegistryCache({ cachePath, client });

    // Confirm ensureWarm stays bounded without marking full-catalog sync
    await cache.ensureWarm(1);
    const warmStatus = await cache.getStatus();
    expect(warmStatus.totalCached).toBe(1);
    expect(warmStatus.isFullCatalogSynced).toBe(false);

    // Reset call count for explicit full-catalog sync across all 3 pages
    callCount = 1; // skip initial 429 so callCount === 2 starts at page 1
    const progressPages: number[] = [];
    const syncResult = await cache.sync({
      forceFull: true,
      pageSize: 1,
      onProgress: (p) => progressPages.push(p.page),
    });

    expect(syncResult.incremental).toBe(false);
    expect(syncResult.completedFullCatalog).toBe(true);
    expect(syncResult.pagesFetched).toBe(3);
    expect(syncResult.totalCached).toBe(3);
    expect(progressPages).toEqual([1, 2, 3]);

    const status = await cache.getStatus();
    expect(status.isFullCatalogSynced).toBe(true);
    expect(status.totalCached).toBe(3);

    // Reload from disk in a fresh RegistryCache instance to confirm persistence
    const reloadedCache = new RegistryCache({ cachePath, client });
    const reloadedStatus = await reloadedCache.getStatus();
    expect(reloadedStatus.isFullCatalogSynced).toBe(true);
    expect(reloadedStatus.totalCached).toBe(3);

    // Invoke via executeSearchRegistry with syncCache: 'full' and < 3-char query
    callCount = 1;
    const searchRes = await executeSearchRegistry(
      { query: 'p3', limit: 5, syncCache: 'full' },
      { client, cache: reloadedCache }
    );
    expect(searchRes.searchMode).toBe('local-cache');
    expect(searchRes.syncResult?.completedFullCatalog).toBe(true);
    expect(searchRes.servers.map((s) => s.name)).toEqual(['io.github.example/page-three-db']);
  });
});
