import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { ConnectionPool } from '../manager/connection-pool.js';
import { SecretsStore } from '../manager/secrets-store.js';
import { StateStore } from '../manager/state-store.js';
import { RegistryCache } from '../registry/cache.js';
import { RegistryClient } from '../registry/client.js';
import { registerAdvancedTools } from '../tools/advanced-tools.js';
import { registerConfigTools } from '../tools/config-tools.js';
import { registerLifecycleTools } from '../tools/lifecycle-tools.js';
import { registerSearchTools } from '../tools/search-tools.js';
import { createComponentLogger } from '../utils/logger.js';
import type { DnsLookupFn } from '../utils/network-policy.js';
import { Router } from './router.js';

export const MCPFORGE_SERVER_NAME = 'MCPForge';
export const MCPFORGE_SERVER_VERSION = '1.0.0';

const log = createComponentLogger('server');

export type ShutdownHook = () => Promise<void> | void;

export interface MCPForgeServerOptions {
  registryClient?: RegistryClient;
  registryCache?: RegistryCache;
  stateStore?: StateStore;
  secretsStore?: SecretsStore;
  toolCallTimeoutMs?: number;
  connectTimeoutMs?: number;
  maxConnections?: number;
  maxConcurrentCalls?: number;
  outboundLookupFn?: DnsLookupFn;
}

/**
 * Core MCPForge gateway server wrapping the official SDK McpServer.
 * Manages capabilities, dynamic listChanged notifications, child server pooling,
 * and graceful shutdown hooks.
 */
export class MCPForgeServer {
  readonly mcpServer: McpServer;
  readonly registryClient: RegistryClient;
  readonly registryCache: RegistryCache;
  readonly stateStore: StateStore;
  readonly router: Router;
  readonly connectionPool: ConnectionPool;
  readonly secretsStore: SecretsStore;
  private readonly shutdownHooks: ShutdownHook[] = [];

  constructor(options: MCPForgeServerOptions = {}) {
    this.registryClient = options.registryClient ?? new RegistryClient();
    this.registryCache =
      options.registryCache ?? new RegistryCache({ client: this.registryClient });
    this.stateStore = options.stateStore ?? new StateStore();
    this.secretsStore = options.secretsStore ?? new SecretsStore();

    this.mcpServer = new McpServer(
      {
        name: MCPFORGE_SERVER_NAME,
        version: MCPFORGE_SERVER_VERSION,
      },
      {
        capabilities: {
          tools: { listChanged: true },
          resources: { listChanged: true },
          prompts: { listChanged: true },
          logging: {},
        },
        instructions:
          'MCPForge is a meta-MCP gateway for discovering, installing, connecting, and managing MCP servers dynamically at runtime.',
      }
    );

    this.router = new Router(this.mcpServer, {
      toolCallTimeoutMs: options.toolCallTimeoutMs,
      maxConcurrentCalls: options.maxConcurrentCalls,
    });
    this.connectionPool = new ConnectionPool({
      stateStore: this.stateStore,
      secretsStore: this.secretsStore,
      router: this.router,
      connectTimeoutMs: options.connectTimeoutMs,
      maxConnections: options.maxConnections,
      outboundLookupFn: options.outboundLookupFn,
    });

    this.registerShutdownHook(() => this.connectionPool.disconnectAll());

    registerSearchTools(this.mcpServer, {
      client: this.registryClient,
      cache: this.registryCache,
    });

    registerLifecycleTools(this.mcpServer, {
      client: this.registryClient,
      cache: this.registryCache,
      stateStore: this.stateStore,
      connectionPool: this.connectionPool,
      secretsStore: this.secretsStore,
    });

    registerAdvancedTools(this.mcpServer, {
      stateStore: this.stateStore,
      connectionPool: this.connectionPool,
      secretsStore: this.secretsStore,
      client: this.registryClient,
      cache: this.registryCache,
      outboundLookupFn: options.outboundLookupFn,
    });

    registerConfigTools(this.mcpServer, {
      stateStore: this.stateStore,
      connectionPool: this.connectionPool,
      secretsStore: this.secretsStore,
    });

    log.debug(
      { name: MCPFORGE_SERVER_NAME, version: MCPFORGE_SERVER_VERSION },
      'Initialized MCPForgeServer instance'
    );
  }

  registerShutdownHook(hook: ShutdownHook): void {
    this.shutdownHooks.push(hook);
  }

  async connect(transport: Transport): Promise<void> {
    await this.mcpServer.connect(transport);
    log.info('MCPForgeServer connected to transport');
  }

  async connectAutoStartServers(): Promise<void> {
    await this.connectionPool.connectAutoStartServers();
  }

  isConnected(): boolean {
    return this.mcpServer.isConnected();
  }

  sendToolListChanged(): void {
    if (this.mcpServer.isConnected()) {
      this.mcpServer.sendToolListChanged();
    }
  }

  sendResourceListChanged(): void {
    if (this.mcpServer.isConnected()) {
      this.mcpServer.sendResourceListChanged();
    }
  }

  sendPromptListChanged(): void {
    if (this.mcpServer.isConnected()) {
      this.mcpServer.sendPromptListChanged();
    }
  }

  async close(): Promise<void> {
    for (const hook of [...this.shutdownHooks].reverse()) {
      try {
        await hook();
      } catch (err) {
        log.error({ err }, 'Error executing shutdown hook');
      }
    }

    if (this.mcpServer.isConnected()) {
      await this.mcpServer.close();
    }
    log.info('MCPForgeServer closed');
  }
}

export function createMCPForgeServer(options?: MCPForgeServerOptions): MCPForgeServer {
  return new MCPForgeServer(options);
}
