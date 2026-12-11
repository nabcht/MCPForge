import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { writePrivateFileAtomically } from '../utils/atomic-file.js';
import { MCPForgeError, formatZodError } from '../utils/errors.js';
import { withFileLock } from '../utils/file-lock.js';
import { createComponentLogger, MCPFORGE_HOME_DIR } from '../utils/logger.js';

export const DEFAULT_CONFIG_PATH = path.join(MCPFORGE_HOME_DIR, 'config.json');

const log = createComponentLogger('state-store');

export const ServerTransportTypeSchema = z.enum(['stdio', 'streamable-http', 'sse']);
export const DEFAULT_OAUTH_CALLBACK_PORT = 38127;

export const OAuthConfigSchema = z.object({
  clientId: z.string().min(1),
  scopes: z.array(z.string()).default([]),
  redirectPort: z.number().int().min(1024).max(65535).default(DEFAULT_OAUTH_CALLBACK_PORT),
});

export type OAuthConfig = z.infer<typeof OAuthConfigSchema>;

export const ServerConfigEntrySchema = z.object({
  registryName: z.string().optional(),
  version: z.string().optional(),
  source: z.enum(['registry', 'custom']),
  path: z.string().optional(),
  transport: ServerTransportTypeSchema,
  command: z.string().optional(),
  args: z.array(z.string()).optional(),
  url: z.string().optional(),
  headers: z.record(z.string(), z.string()).optional(),
  oauth: OAuthConfigSchema.optional(),
  allowLoopback: z.boolean().optional(),
  allowPrivateNetwork: z.boolean().optional(),
  env: z.record(z.string(), z.string()).default({}),
  autoConnect: z.boolean().default(true),
  enabled: z.boolean().default(true),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
});

export const MCPForgeConfigSchema = z.object({
  version: z.string().default('1.0.0'),
  servers: z.record(z.string(), ServerConfigEntrySchema).default({}),
});

export type ServerTransportType = z.infer<typeof ServerTransportTypeSchema>;
export type ServerConfigEntry = z.infer<typeof ServerConfigEntrySchema>;
export type MCPForgeConfig = z.infer<typeof MCPForgeConfigSchema>;

export interface StateStoreOptions {
  configPath?: string;
}

export function expandTildePath(value: string): string {
  if (value === '~') {
    return os.homedir();
  }
  if (value.startsWith('~/') || value.startsWith('~\\')) {
    return path.join(os.homedir(), value.slice(2));
  }
  return value;
}

export function maskEnvRecord(env: Record<string, string>): Record<string, string> {
  const masked: Record<string, string> = {};
  for (const key of Object.keys(env)) {
    masked[key] = '***REDACTED***';
  }
  return masked;
}

export class StateStore {
  readonly configPath: string;
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(options: StateStoreOptions = {}) {
    this.configPath = options.configPath ?? DEFAULT_CONFIG_PATH;
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.writeQueue.then(fn, fn);
    this.writeQueue = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  async load(): Promise<MCPForgeConfig> {
    try {
      const raw = await fs.readFile(this.configPath, 'utf8');
      const parsedJson = JSON.parse(raw) as unknown;
      const validated = MCPForgeConfigSchema.safeParse(parsedJson);
      if (!validated.success) {
        throw new MCPForgeError(
          'INTERNAL_ERROR',
          `Invalid config schema at ${this.configPath}: ${formatZodError(validated.error)}`
        );
      }
      return validated.data;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'ENOENT') {
        return { version: '1.0.0', servers: {} };
      }
      if (err instanceof MCPForgeError) {
        throw err;
      }
      throw new MCPForgeError(
        'INTERNAL_ERROR',
        `Failed to read config from ${this.configPath}: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  async save(config: MCPForgeConfig): Promise<void> {
    const validated = MCPForgeConfigSchema.parse(config);
    await writePrivateFileAtomically(this.configPath, JSON.stringify(validated, null, 2));
    log.debug({ configPath: this.configPath }, 'Saved MCPForge config atomically');
  }

  async getServer(alias: string): Promise<ServerConfigEntry | undefined> {
    const config = await this.load();
    return config.servers[alias];
  }

  async listServers(): Promise<Record<string, ServerConfigEntry>> {
    const config = await this.load();
    return config.servers;
  }

  async upsertServer(alias: string, entry: ServerConfigEntry): Promise<ServerConfigEntry> {
    return await this.enqueue(() =>
      withFileLock(this.configPath, async () => {
        const config = await this.load();
        const now = new Date().toISOString();
        const existing = config.servers[alias];
        const nextEntry: ServerConfigEntry = {
          ...entry,
          createdAt: existing?.createdAt ?? entry.createdAt ?? now,
          updatedAt: now,
        };
        config.servers[alias] = nextEntry;
        await this.save(config);
        return nextEntry;
      })
    );
  }

  async updateEnv(alias: string, envUpdates: Record<string, string>): Promise<ServerConfigEntry> {
    return await this.updateBindings(alias, { envUpdates });
  }

  async updateBindings(
    alias: string,
    updates: {
      envUpdates?: Record<string, string>;
      headerUpdates?: Record<string, string>;
    }
  ): Promise<ServerConfigEntry> {
    return await this.enqueue(() =>
      withFileLock(this.configPath, async () => {
        const config = await this.load();
        const existing = config.servers[alias];
        if (!existing) {
          throw new MCPForgeError('NOT_FOUND', `Installed server "${alias}" not found`);
        }
        const nextHeaders = updates.headerUpdates
          ? {
              ...existing.headers,
              ...updates.headerUpdates,
            }
          : existing.headers;
        const nextEntry: ServerConfigEntry = {
          ...existing,
          env: {
            ...existing.env,
            ...(updates.envUpdates ?? {}),
          },
          ...(nextHeaders ? { headers: nextHeaders } : {}),
          updatedAt: new Date().toISOString(),
        };
        config.servers[alias] = nextEntry;
        await this.save(config);
        return nextEntry;
      })
    );
  }

  async removeServer(alias: string): Promise<boolean> {
    return await this.enqueue(() =>
      withFileLock(this.configPath, async () => {
        const config = await this.load();
        if (!config.servers[alias]) {
          return false;
        }
        delete config.servers[alias];
        await this.save(config);
        return true;
      })
    );
  }

  async replaceAll(config: MCPForgeConfig): Promise<void> {
    await this.enqueue(() =>
      withFileLock(this.configPath, async () => {
        await this.save(config);
      })
    );
  }

  async mergeServers(servers: Record<string, ServerConfigEntry>): Promise<void> {
    await this.enqueue(() =>
      withFileLock(this.configPath, async () => {
        const config = await this.load();
        const now = new Date().toISOString();
        for (const [alias, entry] of Object.entries(servers)) {
          const existing = config.servers[alias];
          config.servers[alias] = {
            ...entry,
            createdAt: existing?.createdAt ?? entry.createdAt ?? now,
            updatedAt: now,
          };
        }
        await this.save(config);
      })
    );
  }
}
