import fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { writePrivateFileAtomically } from '../utils/atomic-file.js';
import { createComponentLogger, MCPFORGE_HOME_DIR } from '../utils/logger.js';
import { RegistryClient, type FetchProgress } from './client.js';
import {
  ServerRecordSchema,
  isServerDeleted,
  matchesTransportFilter,
  type ServerRecord,
  type TransportFilter,
} from './schemas.js';
import { withFileLock } from '../utils/file-lock.js';

export const DEFAULT_REGISTRY_CACHE_PATH = path.join(MCPFORGE_HOME_DIR, 'registry-cache.json');

const log = createComponentLogger('registry-cache');

const RegistryCacheSnapshotSchema = z.object({
  version: z.literal(1),
  lastSyncedAt: z.string().optional(),
  isFullCatalogSynced: z.boolean().optional(),
  servers: z.record(z.string(), ServerRecordSchema),
});

type RegistryCacheSnapshot = z.infer<typeof RegistryCacheSnapshotSchema>;

export interface RegistryCacheOptions {
  cachePath?: string;
  client?: RegistryClient;
  /** Maximum age in ms before an automatic incremental sync runs. */
  syncTtlMs?: number;
  /** Maximum number of catalog records retained in the local snapshot. */
  maxEntries?: number;
}

export interface LocalSearchOptions {
  limit?: number;
  transportFilter?: TransportFilter;
}

export interface SyncOptions {
  forceFull?: boolean;
  maxPages?: number;
  pageSize?: number;
  pageDelayMs?: number;
  signal?: AbortSignal;
  onProgress?: (progress: FetchProgress) => void;
}

export interface SyncResult {
  totalCached: number;
  updatedCount: number;
  pagesFetched: number;
  incremental: boolean;
  completedFullCatalog: boolean;
  lastSyncedAt?: string;
  cachePath: string;
}

export interface RegistryCacheStatus {
  cachePath: string;
  totalCached: number;
  maxEntries: number;
  lastSyncedAt?: string;
  isFullCatalogSynced: boolean;
  isStale: boolean;
}

const DEFAULT_SYNC_TTL_MS = 15 * 60 * 1000;
const DEFAULT_MAX_CACHE_ENTRIES = 5000;

export class RegistryCache {
  readonly cachePath: string;
  private readonly client: RegistryClient;
  private readonly syncTtlMs: number;
  private readonly maxEntries: number;

  constructor(options: RegistryCacheOptions = {}) {
    this.cachePath = options.cachePath ?? DEFAULT_REGISTRY_CACHE_PATH;
    this.client = options.client ?? new RegistryClient();
    this.syncTtlMs = options.syncTtlMs ?? DEFAULT_SYNC_TTL_MS;
    this.maxEntries = options.maxEntries ?? DEFAULT_MAX_CACHE_ENTRIES;
  }

  async load(): Promise<RegistryCacheSnapshot> {
    return await this.readSnapshotFromDisk();
  }

  private async readSnapshotFromDisk(): Promise<RegistryCacheSnapshot> {
    try {
      const content = await fs.readFile(this.cachePath, 'utf8');
      const parsedJson = JSON.parse(content) as unknown;
      const validated = RegistryCacheSnapshotSchema.safeParse(parsedJson);
      if (validated.success) {
        return validated.data;
      }
      log.warn('Registry cache file failed schema validation; resetting snapshot');
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code !== 'ENOENT') {
        log.warn({ err }, 'Failed to read registry cache; initializing empty snapshot');
      }
    }

    return { version: 1, servers: {} };
  }

  private async save(snapshot: RegistryCacheSnapshot): Promise<void> {
    await writePrivateFileAtomically(this.cachePath, JSON.stringify(snapshot, null, 2));
  }

  isStale(snapshot: RegistryCacheSnapshot): boolean {
    if (Object.keys(snapshot.servers).length === 0 || !snapshot.lastSyncedAt) {
      return true;
    }
    const lastMs = Date.parse(snapshot.lastSyncedAt);
    if (Number.isNaN(lastMs)) {
      return true;
    }
    return Date.now() - lastMs > this.syncTtlMs;
  }

  private prune(snapshot: RegistryCacheSnapshot): RegistryCacheSnapshot {
    const names = Object.keys(snapshot.servers);
    if (names.length <= this.maxEntries) {
      return snapshot;
    }
    const keep = new Set(names.slice(-this.maxEntries));
    return {
      ...snapshot,
      servers: Object.fromEntries(
        Object.entries(snapshot.servers).filter(([name]) => keep.has(name))
      ),
    };
  }

  /**
   * Synchronizes the local cache from the Official MCP Registry.
   * Uses `?updated_since=<ISO_TIMESTAMP>` for incremental updates when a previous
   * snapshot timestamp exists and `forceFull` is not set; otherwise paginates
   * through the full catalog until all cursors are exhausted.
   */
  async sync(options: SyncOptions = {}): Promise<SyncResult> {
    const snapshot = await this.load();
    const incremental = Boolean(!options.forceFull && snapshot.lastSyncedAt);
    const updatedSince = incremental ? snapshot.lastSyncedAt : undefined;
    const syncStartedAt = new Date().toISOString();

    const { records, pagesFetched, truncatedByMaxPages } =
      await this.client.fetchAllLatestServersDetailed({
        limit: options.pageSize ?? 100,
        updatedSince,
        maxPages: options.maxPages,
        includeDeleted: true,
        pageDelayMs: options.pageDelayMs,
        signal: options.signal,
        onProgress: options.onProgress,
      });

    let updatedSnapshot!: RegistryCacheSnapshot;
    let completedFullCatalog = false;
    let nextLastSyncedAt: string | undefined;
    await withFileLock(this.cachePath, async () => {
      const current = await this.readSnapshotFromDisk();
      const nextServers: Record<string, ServerRecord> = incremental
        ? { ...current.servers }
        : Object.fromEntries(
            records
              .filter((record) => !isServerDeleted(record))
              .map((record) => [record.server.name, record])
          );

      for (const record of records) {
        if (isServerDeleted(record)) {
          delete nextServers[record.server.name];
        } else {
          delete nextServers[record.server.name];
          nextServers[record.server.name] = record;
        }
      }

      const allNames = new Set([...Object.keys(snapshot.servers), ...Object.keys(current.servers)]);
      for (const name of allNames) {
        if (JSON.stringify(snapshot.servers[name]) === JSON.stringify(current.servers[name])) {
          continue;
        }
        const concurrentRecord = current.servers[name];
        if (concurrentRecord) {
          nextServers[name] = concurrentRecord;
        } else {
          delete nextServers[name];
        }
      }

      completedFullCatalog =
        !truncatedByMaxPages && (!incremental || Boolean(current.isFullCatalogSynced));
      const currentTimestamp = current.lastSyncedAt ? Date.parse(current.lastSyncedAt) : Number.NaN;
      nextLastSyncedAt = !truncatedByMaxPages
        ? currentTimestamp > Date.parse(syncStartedAt)
          ? current.lastSyncedAt
          : syncStartedAt
        : current.lastSyncedAt;
      updatedSnapshot = this.prune({
        version: 1,
        lastSyncedAt: nextLastSyncedAt,
        isFullCatalogSynced: completedFullCatalog,
        servers: nextServers,
      });
      await this.save(updatedSnapshot);
    });
    const nextServers = updatedSnapshot.servers;

    log.info(
      {
        incremental,
        pagesFetched,
        completedFullCatalog,
        updatedCount: records.length,
        totalCached: Object.keys(nextServers).length,
      },
      'Synchronized MCP Registry cache'
    );

    return {
      totalCached: Object.keys(nextServers).length,
      updatedCount: records.length,
      pagesFetched,
      incremental,
      completedFullCatalog,
      lastSyncedAt: nextLastSyncedAt,
      cachePath: this.cachePath,
    };
  }

  async getStatus(): Promise<RegistryCacheStatus> {
    const snapshot = await this.load();
    return {
      cachePath: this.cachePath,
      totalCached: Object.keys(snapshot.servers).length,
      maxEntries: this.maxEntries,
      lastSyncedAt: snapshot.lastSyncedAt,
      isFullCatalogSynced: Boolean(snapshot.isFullCatalogSynced),
      isStale: this.isStale(snapshot),
    };
  }

  /**
   * Ensures the cache has usable data. Runs incremental sync if a previous full
   * sync timestamp exists and is stale; on a completely cold cache, fetches a
   * bounded initial window (`maxInitialPages`) without marking a full-catalog
   * sync timestamp so future full syncs don't skip remaining pages.
   */
  async ensureWarm(maxInitialPages = 5): Promise<void> {
    const snapshot = await this.load();
    if (snapshot.lastSyncedAt) {
      if (!this.isStale(snapshot)) {
        return;
      }
      try {
        await this.sync();
      } catch (err) {
        if (Object.keys(snapshot.servers).length > 0) {
          log.warn({ err }, 'Incremental registry sync failed; using cached snapshot');
          return;
        }
        throw err;
      }
      return;
    }

    if (Object.keys(snapshot.servers).length > 0) {
      return;
    }

    const records = await this.client.fetchAllLatestServers({
      limit: 100,
      maxPages: maxInitialPages,
      includeDeleted: false,
    });
    await this.upsert(records);
  }

  async upsert(records: readonly ServerRecord[]): Promise<void> {
    if (records.length === 0) {
      return;
    }
    await withFileLock(this.cachePath, async () => {
      const snapshot = await this.readSnapshotFromDisk();
      const nextServers = { ...snapshot.servers };
      for (const record of records) {
        if (isServerDeleted(record)) {
          delete nextServers[record.server.name];
        } else {
          delete nextServers[record.server.name];
          nextServers[record.server.name] = record;
        }
      }
      await this.save(
        this.prune({
          ...snapshot,
          servers: nextServers,
        })
      );
    });
  }

  async get(serverName: string): Promise<ServerRecord | undefined> {
    const snapshot = await this.load();
    return snapshot.servers[serverName];
  }

  async searchLocal(query: string, options: LocalSearchOptions = {}): Promise<ServerRecord[]> {
    const snapshot = await this.load();
    const normalized = query.trim().toLowerCase();
    const limit = options.limit ?? 15;
    const transportFilter = options.transportFilter ?? 'all';

    const matches: ServerRecord[] = [];
    for (const record of Object.values(snapshot.servers)) {
      if (isServerDeleted(record)) {
        continue;
      }
      if (!matchesTransportFilter(record, transportFilter)) {
        continue;
      }
      if (normalized.length > 0) {
        const pkgIdentifiers = (record.server.packages ?? []).map((p) => p.identifier).join(' ');
        const haystack = [
          record.server.name,
          record.server.title ?? '',
          record.server.description,
          pkgIdentifiers,
        ]
          .join(' ')
          .toLowerCase();

        if (!haystack.includes(normalized)) {
          continue;
        }
      }

      matches.push(record);
      if (matches.length >= limit) {
        break;
      }
    }

    return matches;
  }
}
