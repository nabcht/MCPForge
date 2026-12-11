import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { UnauthorizedError } from '@modelcontextprotocol/sdk/client/auth.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import {
  StdioClientTransport,
  getDefaultEnvironment,
} from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import {
  PromptListChangedNotificationSchema,
  ResourceListChangedNotificationSchema,
  ToolListChangedNotificationSchema,
} from '@modelcontextprotocol/sdk/types.js';
import type { CapabilityKind, RegisteredCounts, Router } from '../server/router.js';
import { MCPForgeError, getErrorMessage } from '../utils/errors.js';
import { createComponentLogger } from '../utils/logger.js';
import {
  createPinnedFetch,
  isLoopbackHostname,
  validateAndResolveRemoteUrl,
  type DnsLookupFn,
  type OutboundNetworkPolicy,
} from '../utils/network-policy.js';
import { MCPForgeOAuthClientProvider } from './oauth-client-provider.js';
import { persistEntrySecrets, resolveSecretMap } from './secret-refs.js';
import type { SecretsStore } from './secrets-store.js';
import {
  StateStore,
  expandTildePath,
  maskEnvRecord,
  type ServerConfigEntry,
} from './state-store.js';

const log = createComponentLogger('connection-pool');

const MAX_STDERR_LINES = 100;
const DEFAULT_CONNECT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_CONNECTIONS = 64;
const DEFAULT_RECONNECT_MAX_ATTEMPTS = 5;
const DEFAULT_RECONNECT_BASE_DELAY_MS = 1_000;
const DEFAULT_RECONNECT_MAX_DELAY_MS = 30_000;

export type ConnectionStatus =
  'connected' | 'disconnected' | 'degraded' | 'connecting' | 'authorization_required';

export type ReconnectStatus = 'idle' | 'scheduled' | 'reconnecting' | 'exhausted';

export interface ServerRuntimeStatus {
  alias: string;
  status: ConnectionStatus;
  source: ServerConfigEntry['source'];
  registryName?: string;
  version?: string;
  transport: ServerConfigEntry['transport'];
  enabled: boolean;
  autoConnect: boolean;
  connectedAt?: string;
  lastError?: string;
  authorizationUrl?: string;
  redirectUri?: string;
  counts: RegisteredCounts;
  env: Record<string, string>;
  stderrTail: string[];
  reconnectStatus?: ReconnectStatus;
  reconnectAttempts?: number;
}

interface ManagedConnection {
  alias: string;
  config: ServerConfigEntry;
  status: ConnectionStatus;
  client?: Client;
  transport?: Transport;
  connectedAt?: string;
  lastError?: string;
  authorizationUrl?: string;
  redirectUri?: string;
  counts: RegisteredCounts;
  stderrTail: string[];
  intentionalDisconnect: boolean;
  disconnectRequested: boolean;
  oauthFlowPending: boolean;
  oauthProvider?: MCPForgeOAuthClientProvider;
  reconnectStatus: ReconnectStatus;
  reconnectAttempts: number;
  reconnectTimer?: ReturnType<typeof setTimeout>;
}

export interface ConnectionPoolOptions {
  stateStore: StateStore;
  secretsStore: SecretsStore;
  router: Router;
  connectTimeoutMs?: number;
  maxConnections?: number;
  outboundLookupFn?: DnsLookupFn;
  reconnectMaxAttempts?: number;
  reconnectBaseDelayMs?: number;
}

export function getOutboundPolicyForServer(
  config: ServerConfigEntry,
  lookupFn?: DnsLookupFn
): OutboundNetworkPolicy {
  return {
    allowLoopback: config.allowLoopback ?? config.source === 'custom',
    allowPrivateNetwork: Boolean(config.allowPrivateNetwork),
    lookupFn,
  };
}

export class ConnectionPool {
  private readonly stateStore: StateStore;
  private readonly secretsStore: SecretsStore;
  private readonly router: Router;
  private readonly connectTimeoutMs: number;
  private readonly maxConnections: number;
  private readonly outboundLookupFn?: DnsLookupFn;
  private readonly reconnectMaxAttempts: number;
  private readonly reconnectBaseDelayMs: number;
  private readonly connections = new Map<string, ManagedConnection>();
  private readonly lifecycleLocks = new Map<string, Promise<void>>();

  constructor(options: ConnectionPoolOptions) {
    this.stateStore = options.stateStore;
    this.secretsStore = options.secretsStore;
    this.router = options.router;
    this.connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    this.maxConnections = options.maxConnections ?? DEFAULT_MAX_CONNECTIONS;
    this.outboundLookupFn = options.outboundLookupFn;
    this.reconnectMaxAttempts = options.reconnectMaxAttempts ?? DEFAULT_RECONNECT_MAX_ATTEMPTS;
    this.reconnectBaseDelayMs = options.reconnectBaseDelayMs ?? DEFAULT_RECONNECT_BASE_DELAY_MS;
  }

  private async serializeLifecycle<T>(alias: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.lifecycleLocks.get(alias) ?? Promise.resolve();
    let release: (() => void) | undefined;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const next = previous.then(() => current);
    this.lifecycleLocks.set(alias, next);
    await previous;
    try {
      return await operation();
    } finally {
      release?.();
      if (this.lifecycleLocks.get(alias) === next) {
        this.lifecycleLocks.delete(alias);
      }
    }
  }

  private cancelReconnect(entry: ManagedConnection): void {
    if (entry.reconnectTimer) {
      clearTimeout(entry.reconnectTimer);
      entry.reconnectTimer = undefined;
    }
  }

  private scheduleReconnect(alias: string, entry: ManagedConnection): void {
    if (
      entry.intentionalDisconnect ||
      entry.disconnectRequested ||
      entry.status === 'authorization_required'
    ) {
      return;
    }
    if (entry.reconnectAttempts >= this.reconnectMaxAttempts) {
      entry.reconnectStatus = 'exhausted';
      entry.lastError = `Reconnect attempts exhausted after ${entry.reconnectAttempts} failures`;
      return;
    }
    if (entry.reconnectTimer) {
      return;
    }

    entry.reconnectStatus = 'scheduled';
    const attempt = entry.reconnectAttempts + 1;
    const exponentialDelay = Math.min(
      DEFAULT_RECONNECT_MAX_DELAY_MS,
      this.reconnectBaseDelayMs * 2 ** (attempt - 1)
    );
    const jitter = Math.floor(Math.random() * 250);
    const delayMs = exponentialDelay + jitter;
    entry.reconnectTimer = setTimeout(() => {
      entry.reconnectTimer = undefined;
      if (entry.intentionalDisconnect || entry.disconnectRequested) {
        return;
      }
      entry.reconnectAttempts = attempt;
      entry.reconnectStatus = 'reconnecting';
      entry.status = 'connecting';
      log.warn({ alias, attempt, delayMs }, 'Reconnecting child MCP server');
      void this.connectServer(alias, entry.config).catch((err: unknown) => {
        log.warn({ alias, attempt, err }, 'Child reconnect attempt failed');
        const retryEntry = this.connections.get(alias);
        if (!retryEntry || retryEntry.status === 'connected') {
          return;
        }
        retryEntry.intentionalDisconnect = false;
        retryEntry.disconnectRequested = false;
        retryEntry.reconnectAttempts = attempt;
        retryEntry.status = 'degraded';
        retryEntry.lastError = getErrorMessage(err);
        retryEntry.reconnectStatus =
          attempt >= this.reconnectMaxAttempts ? 'exhausted' : 'scheduled';
        if (retryEntry.reconnectStatus !== 'exhausted') {
          this.scheduleReconnect(alias, retryEntry);
        }
      });
    }, delayMs);
  }

  private async migratePlaintextSecrets(
    alias: string,
    config: ServerConfigEntry
  ): Promise<ServerConfigEntry> {
    const { entry, changed } = await persistEntrySecrets(alias, config, this.secretsStore);
    if (!changed) {
      return config;
    }
    await this.stateStore.upsertServer(alias, entry);
    log.info({ alias }, 'Migrated plaintext server secrets to protected secret references');
    return entry;
  }

  private async createTransport(
    alias: string,
    config: ServerConfigEntry,
    stderrTail: string[],
    oauthProvider?: MCPForgeOAuthClientProvider
  ): Promise<Transport> {
    if (config.transport === 'stdio') {
      if (!config.command) {
        throw new MCPForgeError('INVALID_INPUT', `Stdio server "${alias}" is missing a command`);
      }

      const command = expandTildePath(config.command);
      const args = (config.args ?? []).map(expandTildePath);
      const resolvedEnv = await resolveSecretMap(alias, config.env, 'env', this.secretsStore);
      const transport = new StdioClientTransport({
        command,
        args,
        env: {
          ...getDefaultEnvironment(),
          ...resolvedEnv,
        },
        stderr: 'pipe',
      });

      const stderrStream = transport.stderr;
      if (stderrStream) {
        let partial = '';
        stderrStream.on('data', (chunk: Buffer | string) => {
          const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
          partial += text;
          const parts = partial.split(/\r?\n/);
          partial = parts.pop() ?? '';
          for (const line of parts) {
            if (line.length > 0) {
              stderrTail.push(line);
              if (stderrTail.length > MAX_STDERR_LINES) {
                stderrTail.shift();
              }
              log.debug(
                { alias, childStderrLength: line.length },
                'Child server emitted stderr; content retained in private stderr tail'
              );
            }
          }
        });
      }

      return transport;
    }

    if (!config.url) {
      throw new MCPForgeError('INVALID_INPUT', `Remote server "${alias}" is missing a URL`);
    }

    let url: URL;
    try {
      url = new URL(config.url);
    } catch {
      throw new MCPForgeError('INVALID_INPUT', `Invalid URL for remote server "${alias}"`);
    }

    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw new MCPForgeError(
        'SECURITY_VIOLATION',
        `Remote server "${alias}" has disallowed URL protocol "${url.protocol}"`
      );
    }
    if (config.oauth && url.protocol === 'http:' && !isLoopbackHostname(url.hostname)) {
      throw new MCPForgeError(
        'SECURITY_VIOLATION',
        `OAuth requires HTTPS for remote server "${alias}"`
      );
    }
    if (
      config.oauth &&
      Object.keys(config.headers ?? {}).some((key) => key.toLowerCase() === 'authorization')
    ) {
      throw new MCPForgeError(
        'INVALID_INPUT',
        `Server "${alias}" cannot combine OAuth with a static Authorization header`
      );
    }

    const networkPolicy = getOutboundPolicyForServer(config, this.outboundLookupFn);
    await validateAndResolveRemoteUrl(config.url, networkPolicy);
    const pinnedFetch = createPinnedFetch(networkPolicy);

    const resolvedHeaders = await resolveSecretMap(
      alias,
      config.headers,
      'header',
      this.secretsStore
    );
    const requestInit: RequestInit | undefined =
      resolvedHeaders && Object.keys(resolvedHeaders).length > 0
        ? { headers: resolvedHeaders }
        : undefined;

    if (config.transport === 'sse') {
      return new SSEClientTransport(url, {
        requestInit,
        authProvider: oauthProvider,
        fetch: pinnedFetch,
      });
    }

    return new StreamableHTTPClientTransport(url, {
      requestInit,
      authProvider: oauthProvider,
      fetch: pinnedFetch,
    });
  }

  private scheduleCapabilityRefresh(
    alias: string,
    entry: ManagedConnection,
    client: Client,
    kind: CapabilityKind
  ): void {
    void this.router
      .refreshCapabilityKind(alias, client, kind)
      .then((counts) => {
        if (entry.client === client && !entry.disconnectRequested) {
          entry.counts = counts;
        }
      })
      .catch((err: unknown) => {
        log.warn({ alias, kind, err }, 'Failed to refresh child capabilities after list_changed');
      });
  }

  private createClient(alias: string, entry: ManagedConnection): Client {
    const client = new Client(
      { name: `MCPForge-proxy-${alias}`, version: '1.0.0' },
      { capabilities: {} }
    );
    client.onclose = () => {
      if (
        entry.client !== client ||
        entry.intentionalDisconnect ||
        entry.status === 'degraded' ||
        entry.status === 'disconnected' ||
        entry.status === 'authorization_required' ||
        (entry.config.oauth !== undefined && entry.status === 'connecting')
      ) {
        return;
      }
      entry.status = 'degraded';
      entry.lastError = 'Connection closed';
      entry.counts = { tools: 0, resources: 0, prompts: 0 };
      this.router.unregisterServerCapabilities(alias, true);
      this.scheduleReconnect(alias, entry);
      log.warn({ alias }, 'Child server degraded after unexpected close');
    };
    client.onerror = (err) => {
      if (entry.client !== client) {
        return;
      }
      if (entry.config.oauth && err instanceof UnauthorizedError) {
        this.handleOAuthUnauthorized(entry, client, entry.transport, entry.oauthProvider);
        return;
      }
      entry.lastError = getErrorMessage(err);
      log.warn({ alias, err }, 'Child MCP client error');
    };
    client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
      if (entry.client !== client || entry.disconnectRequested || entry.intentionalDisconnect) {
        return;
      }
      this.scheduleCapabilityRefresh(alias, entry, client, 'tools');
    });
    client.setNotificationHandler(ResourceListChangedNotificationSchema, () => {
      if (entry.client !== client || entry.disconnectRequested || entry.intentionalDisconnect) {
        return;
      }
      this.scheduleCapabilityRefresh(alias, entry, client, 'resources');
    });
    client.setNotificationHandler(PromptListChangedNotificationSchema, () => {
      if (entry.client !== client || entry.disconnectRequested || entry.intentionalDisconnect) {
        return;
      }
      this.scheduleCapabilityRefresh(alias, entry, client, 'prompts');
    });
    return client;
  }

  async connectServer(
    alias: string,
    configOverride?: ServerConfigEntry
  ): Promise<ServerRuntimeStatus> {
    return await this.serializeLifecycle(alias, () =>
      this.connectServerUnlocked(alias, configOverride)
    );
  }

  private async connectServerUnlocked(
    alias: string,
    configOverride?: ServerConfigEntry
  ): Promise<ServerRuntimeStatus> {
    const storedConfig = configOverride ?? (await this.stateStore.getServer(alias));
    if (!storedConfig) {
      throw new MCPForgeError('NOT_FOUND', `Installed server "${alias}" not found`);
    }
    if (storedConfig.oauth && storedConfig.transport === 'stdio') {
      throw new MCPForgeError(
        'INVALID_INPUT',
        `OAuth is only supported for remote server "${alias}"`
      );
    }

    const activeConnectionsCount = [...this.connections.values()].filter(
      (item) => item.alias !== alias && item.status !== 'disconnected'
    ).length;
    if (activeConnectionsCount >= this.maxConnections) {
      throw new MCPForgeError(
        'INVALID_INPUT',
        `Maximum active child server limit (${this.maxConnections}) reached`
      );
    }

    const config = await this.migratePlaintextSecrets(alias, storedConfig);

    if (this.connections.has(alias)) {
      await this.disconnectServerUnlocked(alias);
    }

    const stderrTail: string[] = [];
    const entry: ManagedConnection = {
      alias,
      config,
      status: 'connecting',
      counts: { tools: 0, resources: 0, prompts: 0 },
      stderrTail,
      intentionalDisconnect: false,
      disconnectRequested: false,
      oauthFlowPending: false,
      reconnectStatus: 'idle',
      reconnectAttempts: 0,
    };

    const oauthProvider = config.oauth
      ? new MCPForgeOAuthClientProvider(alias, config.oauth, this.secretsStore)
      : undefined;
    const client = this.createClient(alias, entry);
    const transport = await this.createTransport(alias, config, stderrTail, oauthProvider);
    entry.oauthProvider = oauthProvider;
    entry.client = client;
    entry.transport = transport;
    this.connections.set(alias, entry);

    transport.onerror = (err) => {
      if (entry.client !== client) {
        return;
      }
      if (config.oauth && err instanceof UnauthorizedError) {
        this.handleOAuthUnauthorized(entry, client, transport, oauthProvider);
        return;
      }
      entry.lastError = getErrorMessage(err);
      log.warn({ alias, err }, 'Child transport error');
    };

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        client.connect(transport),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            reject(
              new MCPForgeError(
                'TIMEOUT',
                `Timed out connecting to "${alias}" after ${this.connectTimeoutMs}ms`
              )
            );
          }, this.connectTimeoutMs);
        }),
      ]);

      const counts = await this.router.registerServerCapabilities(alias, client);
      entry.status = 'connected';
      entry.connectedAt = new Date().toISOString();
      entry.counts = counts;
      entry.lastError = undefined;
      entry.authorizationUrl = undefined;
      entry.redirectUri = undefined;
      log.info({ alias, ...counts }, 'Connected child MCP server');
      return this.toStatus(entry);
    } catch (err) {
      if (err instanceof UnauthorizedError && oauthProvider?.authorizationUrl) {
        this.handleOAuthUnauthorized(entry, client, transport, oauthProvider);
        return this.toStatus(entry);
      }
      entry.intentionalDisconnect = true;
      entry.status = 'degraded';
      entry.lastError = getErrorMessage(err);
      this.router.unregisterServerCapabilities(alias, false);
      oauthProvider?.cancelAuthorization();
      await client.close().catch(() => undefined);
      await transport.close().catch(() => undefined);
      entry.client = undefined;
      entry.transport = undefined;
      throw new MCPForgeError(
        'CONNECTION_ERROR',
        `Failed to connect to "${alias}": ${entry.lastError}`,
        { alias, stderrTail: [...stderrTail] }
      );
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  }

  private handleOAuthUnauthorized(
    entry: ManagedConnection,
    client: Client,
    transport: Transport | undefined,
    provider: MCPForgeOAuthClientProvider | undefined
  ): void {
    if (
      !provider?.authorizationUrl ||
      !transport ||
      entry.oauthFlowPending ||
      entry.disconnectRequested
    ) {
      return;
    }
    entry.status = 'authorization_required';
    entry.authorizationUrl = provider.authorizationUrl.toString();
    entry.redirectUri = provider.redirectUrl;
    entry.lastError = undefined;
    entry.oauthFlowPending = true;
    this.router.unregisterServerCapabilities(entry.alias, true);
    void this.completeOAuthAuthorization(entry, client, transport, provider).finally(() => {
      entry.oauthFlowPending = false;
    });
    log.info(
      { alias: entry.alias, redirectUri: entry.redirectUri },
      'OAuth authorization required'
    );
  }

  private async completeOAuthAuthorization(
    entry: ManagedConnection,
    initialClient: Client,
    initialTransport: Transport,
    provider: MCPForgeOAuthClientProvider
  ): Promise<void> {
    const { alias } = entry;
    try {
      const code = await provider.waitForAuthorizationCode();
      if (entry.disconnectRequested || this.connections.get(alias) !== entry) {
        return;
      }
      if (
        !(initialTransport instanceof StreamableHTTPClientTransport) &&
        !(initialTransport instanceof SSEClientTransport)
      ) {
        throw new MCPForgeError(
          'INTERNAL_ERROR',
          `OAuth transport for "${alias}" cannot finish authorization`
        );
      }
      await initialTransport.finishAuth(code);
      await provider.invalidateCredentials('verifier');
      provider.clearPendingAuthorization();
      if (entry.disconnectRequested || this.connections.get(alias) !== entry) {
        return;
      }

      entry.intentionalDisconnect = true;
      await initialClient.close().catch(() => undefined);
      await initialTransport.close().catch(() => undefined);

      if (entry.disconnectRequested || this.connections.get(alias) !== entry) {
        return;
      }
      const client = this.createClient(alias, entry);
      const transport = await this.createTransport(alias, entry.config, entry.stderrTail, provider);
      entry.client = client;
      entry.transport = transport;
      entry.status = 'connecting';
      entry.intentionalDisconnect = false;
      transport.onerror = (err) => {
        if (entry.client !== client) {
          return;
        }
        if (entry.config.oauth && err instanceof UnauthorizedError) {
          return;
        }
        entry.lastError = getErrorMessage(err);
        log.warn({ alias, err }, 'Child transport error');
      };

      await client.connect(transport);
      if (this.connections.get(alias) !== entry || entry.disconnectRequested) {
        await client.close().catch(() => undefined);
        await transport.close().catch(() => undefined);
        return;
      }
      const counts = await this.router.registerServerCapabilities(alias, client);
      entry.status = 'connected';
      entry.connectedAt = new Date().toISOString();
      entry.counts = counts;
      entry.lastError = undefined;
      entry.authorizationUrl = undefined;
      entry.redirectUri = undefined;
      entry.oauthFlowPending = false;
      log.info({ alias, ...counts }, 'Connected OAuth-protected MCP server');
    } catch (err) {
      if (entry.disconnectRequested || this.connections.get(alias) !== entry) {
        return;
      }
      entry.intentionalDisconnect = true;
      entry.status = 'degraded';
      entry.lastError = getErrorMessage(err);
      entry.authorizationUrl = undefined;
      entry.redirectUri = undefined;
      entry.counts = { tools: 0, resources: 0, prompts: 0 };
      this.router.unregisterServerCapabilities(alias, false);
      provider.cancelAuthorization();
      await entry.client?.close().catch(() => undefined);
      await entry.transport?.close().catch(() => undefined);
      entry.client = undefined;
      entry.transport = undefined;
      log.warn({ alias, err }, 'OAuth authorization or reconnect failed');
    }
  }

  async disconnectServer(alias: string): Promise<ServerRuntimeStatus | undefined> {
    return await this.serializeLifecycle(alias, () => this.disconnectServerUnlocked(alias));
  }

  private async disconnectServerUnlocked(alias: string): Promise<ServerRuntimeStatus | undefined> {
    const entry = this.connections.get(alias);
    if (!entry) {
      const stored = await this.stateStore.getServer(alias);
      if (!stored) {
        return undefined;
      }
      return {
        alias,
        status: 'disconnected',
        source: stored.source,
        registryName: stored.registryName,
        version: stored.version,
        transport: stored.transport,
        enabled: stored.enabled,
        autoConnect: stored.autoConnect,
        counts: { tools: 0, resources: 0, prompts: 0 },
        env: maskEnvRecord(stored.env),
        stderrTail: [],
      };
    }

    entry.intentionalDisconnect = true;
    entry.disconnectRequested = true;
    this.cancelReconnect(entry);
    entry.reconnectStatus = 'idle';
    entry.oauthProvider?.cancelAuthorization();
    this.router.unregisterServerCapabilities(alias, true);

    if (entry.client) {
      await entry.client.close().catch((err: unknown) => {
        log.debug({ alias, err }, 'Ignoring client close error during disconnect');
      });
    }
    if (entry.transport) {
      await entry.transport.close().catch((err: unknown) => {
        log.debug({ alias, err }, 'Ignoring transport close error during disconnect');
      });
    }

    entry.client = undefined;
    entry.transport = undefined;
    entry.oauthProvider = undefined;
    entry.status = 'disconnected';
    entry.counts = { tools: 0, resources: 0, prompts: 0 };

    log.info({ alias }, 'Disconnected child MCP server');
    return this.toStatus(entry);
  }

  async restartServer(alias: string): Promise<ServerRuntimeStatus> {
    return await this.serializeLifecycle(alias, async () => {
      await this.disconnectServerUnlocked(alias);
      return await this.connectServerUnlocked(alias);
    });
  }

  async removeServer(alias: string): Promise<boolean> {
    return await this.serializeLifecycle(alias, async () => {
      await this.disconnectServerUnlocked(alias);
      this.connections.delete(alias);
      await this.secretsStore.unbindAlias(alias);
      return await this.stateStore.removeServer(alias);
    });
  }

  async disconnectAll(): Promise<void> {
    const aliases = [...this.connections.keys()];
    await Promise.allSettled(aliases.map((alias) => this.disconnectServer(alias)));
    log.info({ count: aliases.length }, 'Disconnected all child MCP servers');
  }

  async connectAutoStartServers(): Promise<void> {
    const servers = await this.stateStore.listServers();
    for (const [alias, config] of Object.entries(servers)) {
      if (!config.enabled || !config.autoConnect) {
        continue;
      }
      try {
        await this.connectServer(alias, config);
      } catch (err) {
        log.warn({ alias, err }, 'Failed to auto-connect installed server on startup');
      }
    }
  }

  async getAllStatuses(): Promise<ServerRuntimeStatus[]> {
    const stored = await this.stateStore.listServers();
    const results: ServerRuntimeStatus[] = [];

    for (const [alias, config] of Object.entries(stored)) {
      const live = this.connections.get(alias);
      if (live) {
        results.push(this.toStatus({ ...live, config }));
      } else {
        results.push({
          alias,
          status: 'disconnected',
          source: config.source,
          registryName: config.registryName,
          version: config.version,
          transport: config.transport,
          enabled: config.enabled,
          autoConnect: config.autoConnect,
          counts: { tools: 0, resources: 0, prompts: 0 },
          env: maskEnvRecord(config.env),
          stderrTail: [],
        });
      }
    }

    return results;
  }

  private toStatus(entry: ManagedConnection): ServerRuntimeStatus {
    return {
      alias: entry.alias,
      status: entry.status,
      source: entry.config.source,
      registryName: entry.config.registryName,
      version: entry.config.version,
      transport: entry.config.transport,
      enabled: entry.config.enabled,
      autoConnect: entry.config.autoConnect,
      connectedAt: entry.connectedAt,
      lastError: entry.lastError,
      authorizationUrl: entry.authorizationUrl,
      redirectUri: entry.redirectUri,
      counts: entry.counts,
      env: maskEnvRecord(entry.config.env),
      stderrTail: [...entry.stderrTail],
      reconnectStatus: entry.reconnectStatus,
      reconnectAttempts: entry.reconnectAttempts,
    };
  }
}
