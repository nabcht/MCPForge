import { MCPForgeError, formatZodError } from '../utils/errors.js';
import { createComponentLogger } from '../utils/logger.js';
import {
  ServerListResponseSchema,
  ServerRecordSchema,
  isServerDeleted,
  isServerDeprecated,
  type ServerListResponse,
  type ServerRecord,
} from './schemas.js';

export const DEFAULT_REGISTRY_BASE_URL = 'https://registry.modelcontextprotocol.io';
export const MIN_REMOTE_SEARCH_CHARS = 3;
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_RETRY_BASE_MS = 500;
const MAX_RETRY_DELAY_MS = 10_000;

const log = createComponentLogger('registry-client');

export interface RegistryClientOptions {
  baseUrl?: string;
  timeoutMs?: number;
  maxRetries?: number;
  retryBaseDelayMs?: number;
  fetchFn?: typeof fetch;
}

export interface ListServersParams {
  search?: string;
  version?: string;
  limit?: number;
  cursor?: string;
  updatedSince?: string;
  signal?: AbortSignal;
}

export interface FetchProgress {
  page: number;
  fetchedSoFar: number;
  nextCursor?: string;
}

export interface FetchAllLatestOptions {
  limit?: number;
  updatedSince?: string;
  maxPages?: number;
  includeDeleted?: boolean;
  pageDelayMs?: number;
  signal?: AbortSignal;
  onProgress?: (progress: FetchProgress) => void;
}

export interface FetchAllLatestResult {
  records: ServerRecord[];
  pagesFetched: number;
  truncatedByMaxPages: boolean;
}

export interface InspectedServerResult {
  record: ServerRecord;
  fallbackVersion?: string;
}

/**
 * Checks whether a search query satisfies the Registry API minimum of 3
 * non-whitespace Unicode characters (otherwise the API returns HTTP 422).
 */
export function canUseRemoteSearch(query: string): boolean {
  return [...query.trim()].length >= MIN_REMOTE_SEARCH_CHARS;
}

export class RegistryClient {
  readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly retryBaseDelayMs: number;
  private readonly fetchFn: typeof fetch;

  constructor(options: RegistryClientOptions = {}) {
    this.baseUrl = (options.baseUrl ?? DEFAULT_REGISTRY_BASE_URL).replace(/\/+$/, '');
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
    this.retryBaseDelayMs = options.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_MS;
    this.fetchFn = options.fetchFn ?? fetch;
  }

  private computeRetryDelayMs(response: Response, attempt: number): number {
    const retryAfter = response.headers.get('retry-after');
    if (retryAfter) {
      const seconds = Number(retryAfter);
      if (Number.isFinite(seconds) && seconds >= 0) {
        return Math.min(seconds * 1000, MAX_RETRY_DELAY_MS);
      }
      const dateMs = Date.parse(retryAfter);
      if (!Number.isNaN(dateMs)) {
        return Math.min(Math.max(dateMs - Date.now(), 0), MAX_RETRY_DELAY_MS);
      }
    }
    return Math.min(this.retryBaseDelayMs * 2 ** attempt, MAX_RETRY_DELAY_MS);
  }

  private async sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
    if (ms <= 0) {
      return;
    }
    if (signal?.aborted) {
      throw new MCPForgeError('TIMEOUT', 'Registry request aborted');
    }
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      const onAbort = () => {
        clearTimeout(timer);
        reject(new MCPForgeError('TIMEOUT', 'Registry request aborted'));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  private async requestJson(pathWithQuery: string, signal?: AbortSignal): Promise<unknown> {
    const url = `${this.baseUrl}${pathWithQuery}`;
    log.debug({ url }, 'Requesting Official MCP Registry');

    for (let attempt = 0; attempt <= this.maxRetries; attempt += 1) {
      const timeoutSignal = AbortSignal.timeout(this.timeoutMs);
      const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;

      let response: Response;
      try {
        response = await this.fetchFn(url, {
          method: 'GET',
          headers: {
            Accept: 'application/json',
            'User-Agent': 'MCPForge/1.0.0',
          },
          signal: combinedSignal,
        });
      } catch (err) {
        if (err instanceof Error && err.name === 'TimeoutError') {
          if (attempt < this.maxRetries) {
            await this.sleepWithSignal(this.retryBaseDelayMs * 2 ** attempt, signal);
            continue;
          }
          throw new MCPForgeError('TIMEOUT', `Registry request timed out: ${url}`, { url });
        }
        const message = err instanceof Error ? err.message : String(err);
        if (attempt < this.maxRetries && !signal?.aborted) {
          await this.sleepWithSignal(this.retryBaseDelayMs * 2 ** attempt, signal);
          continue;
        }
        throw new MCPForgeError('REGISTRY_ERROR', `Registry network error: ${message}`, { url });
      }

      if (response.status === 404) {
        throw new MCPForgeError('NOT_FOUND', `Registry resource not found: ${pathWithQuery}`, {
          url,
          status: response.status,
        });
      }

      if ((response.status === 429 || response.status >= 500) && attempt < this.maxRetries) {
        const delayMs = this.computeRetryDelayMs(response, attempt);
        await response.body?.cancel().catch(() => undefined);
        log.warn(
          { url, status: response.status, attempt: attempt + 1, delayMs },
          'Transient Registry API error; retrying'
        );
        await this.sleepWithSignal(delayMs, signal);
        continue;
      }

      if (!response.ok) {
        const bodyText = await response.text().catch(() => '');
        throw new MCPForgeError(
          'REGISTRY_ERROR',
          `Registry API returned HTTP ${response.status} for ${pathWithQuery}: ${bodyText.slice(0, 300)}`,
          { url, status: response.status, body: bodyText }
        );
      }

      try {
        return (await response.json()) as unknown;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        throw new MCPForgeError('REGISTRY_ERROR', `Invalid JSON from registry: ${message}`, {
          url,
        });
      }
    }

    throw new MCPForgeError('REGISTRY_ERROR', `Registry request failed after retries: ${url}`, {
      url,
    });
  }

  async listServers(params: ListServersParams = {}): Promise<ServerListResponse> {
    const query = new URLSearchParams();
    query.set('version', params.version ?? 'latest');

    if (params.limit !== undefined) {
      query.set('limit', String(params.limit));
    }
    if (params.cursor) {
      query.set('cursor', params.cursor);
    }
    if (params.updatedSince) {
      query.set('updated_since', params.updatedSince);
    }
    if (params.search !== undefined && canUseRemoteSearch(params.search)) {
      query.set('search', params.search.trim());
    }

    const raw = await this.requestJson(`/v0.1/servers?${query.toString()}`, params.signal);
    const parsed = ServerListResponseSchema.safeParse(raw);
    if (!parsed.success) {
      throw new MCPForgeError(
        'REGISTRY_ERROR',
        `Failed to parse registry server list response: ${formatZodError(parsed.error)}`
      );
    }
    return parsed.data;
  }

  async fetchAllLatestServersDetailed(
    options: FetchAllLatestOptions = {}
  ): Promise<FetchAllLatestResult> {
    const pageSize = options.limit ?? 100;
    const maxPages = options.maxPages ?? Number.POSITIVE_INFINITY;
    const pageDelayMs = options.pageDelayMs ?? 0;
    const results: ServerRecord[] = [];
    const seenCursors = new Set<string>();
    let cursor: string | undefined;
    let pagesFetched = 0;
    let truncatedByMaxPages = false;

    while (pagesFetched < maxPages) {
      const response = await this.listServers({
        version: 'latest',
        limit: pageSize,
        cursor,
        updatedSince: options.updatedSince,
        signal: options.signal,
      });
      pagesFetched += 1;

      const records = response.servers ?? [];
      for (const record of records) {
        if (!options.includeDeleted && isServerDeleted(record)) {
          continue;
        }
        results.push(record);
      }

      const nextCursor = response.metadata.nextCursor;
      options.onProgress?.({
        page: pagesFetched,
        fetchedSoFar: results.length,
        nextCursor,
      });

      if (
        !nextCursor ||
        nextCursor === cursor ||
        seenCursors.has(nextCursor) ||
        records.length === 0
      ) {
        break;
      }

      if (pagesFetched >= maxPages) {
        truncatedByMaxPages = true;
        break;
      }

      seenCursors.add(nextCursor);
      cursor = nextCursor;
      if (pageDelayMs > 0) {
        await this.sleepWithSignal(pageDelayMs, options.signal);
      }
    }

    return {
      records: results,
      pagesFetched,
      truncatedByMaxPages,
    };
  }

  async fetchAllLatestServers(options: FetchAllLatestOptions = {}): Promise<ServerRecord[]> {
    const { records } = await this.fetchAllLatestServersDetailed(options);
    return records;
  }

  async getServerVersion(serverName: string, version = 'latest'): Promise<ServerRecord> {
    const encodedName = encodeURIComponent(serverName);
    const encodedVersion = encodeURIComponent(version);
    const raw = await this.requestJson(`/v0.1/servers/${encodedName}/versions/${encodedVersion}`);
    const parsed = ServerRecordSchema.safeParse(raw);
    if (!parsed.success) {
      throw new MCPForgeError(
        'REGISTRY_ERROR',
        `Failed to parse registry server manifest for ${serverName}@${version}: ${formatZodError(parsed.error)}`
      );
    }
    return parsed.data;
  }

  async getServerVersions(serverName: string): Promise<ServerRecord[]> {
    const encodedName = encodeURIComponent(serverName);
    const records: ServerRecord[] = [];
    const seenCursors = new Set<string>();
    let cursor: string | undefined;

    while (true) {
      const query = new URLSearchParams();
      if (cursor) {
        query.set('cursor', cursor);
      }
      const raw = await this.requestJson(
        `/v0.1/servers/${encodedName}/versions${query.size > 0 ? `?${query}` : ''}`
      );
      const parsed = ServerListResponseSchema.safeParse(raw);
      if (!parsed.success) {
        throw new MCPForgeError(
          'REGISTRY_ERROR',
          `Failed to parse registry versions list for ${serverName}: ${formatZodError(parsed.error)}`
        );
      }

      const page = parsed.data.servers ?? [];
      records.push(...page);
      const nextCursor = parsed.data.metadata.nextCursor;
      if (
        !nextCursor ||
        nextCursor === cursor ||
        seenCursors.has(nextCursor) ||
        page.length === 0
      ) {
        break;
      }
      seenCursors.add(nextCursor);
      cursor = nextCursor;
    }

    return records;
  }

  /**
   * Fetches a server manifest and checks for a non-deprecated fallback version
   * when the requested version (typically "latest") is marked deprecated.
   */
  async inspectServer(serverName: string, version = 'latest'): Promise<InspectedServerResult> {
    const record = await this.getServerVersion(serverName, version);
    if (!isServerDeprecated(record)) {
      return { record };
    }

    try {
      const versions = await this.getServerVersions(serverName);
      const nonDeprecated = versions.find(
        (candidate) => !isServerDeprecated(candidate) && !isServerDeleted(candidate)
      );
      return {
        record,
        fallbackVersion: nonDeprecated?.server.version,
      };
    } catch (err) {
      log.warn({ serverName, err }, 'Failed to fetch fallback versions for deprecated server');
      return { record };
    }
  }
}
