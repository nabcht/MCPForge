import { createHash } from 'node:crypto';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import type {
  McpServer,
  RegisteredPrompt,
  RegisteredResource,
  RegisteredTool,
} from '@modelcontextprotocol/sdk/server/mcp.js';
import type {
  CallToolResult,
  GetPromptResult,
  Prompt,
  ReadResourceResult,
  Resource,
  Tool,
} from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import {
  MCPForgeError,
  formatToolErrorResult,
  getErrorMessage,
  toMcpError,
} from '../utils/errors.js';
import { createComponentLogger } from '../utils/logger.js';

const log = createComponentLogger('router');

export const DEFAULT_TOOL_CALL_TIMEOUT_MS = 30_000;
export const DEFAULT_MAX_CAPABILITY_ITEMS = 1000;
export const DEFAULT_MAX_CONCURRENT_PROXIED_CALLS = 64;

export type CapabilityKind = 'tools' | 'resources' | 'prompts';

export interface RouterOptions {
  toolCallTimeoutMs?: number;
  maxCapabilityItems?: number;
  maxConcurrentCalls?: number;
}

interface AliasRegistrations {
  tools: RegisteredTool[];
  resources: RegisteredResource[];
  prompts: RegisteredPrompt[];
}

function removeRegistrations(registrations: AliasRegistrations): void {
  removeKindRegistrations(registrations.tools);
  removeKindRegistrations(registrations.resources);
  removeKindRegistrations(registrations.prompts);
}

function removeKindRegistrations(
  items: Array<RegisteredTool | RegisteredResource | RegisteredPrompt>
): void {
  for (const item of items) {
    item.remove();
  }
}

export interface RegisteredCounts {
  tools: number;
  resources: number;
  prompts: number;
}

/**
 * Builds a deterministic, collision-safe tool/prompt name matching ^[a-zA-Z0-9_-]{1,64}$.
 */
export function buildNamespacedName(alias: string, memberName: string): string {
  const sanitize = (value: string): string => {
    const cleaned = value.replace(/[^a-zA-Z0-9_-]/g, '_');
    return cleaned.length > 0 ? cleaned : 'unnamed';
  };

  const prefix = sanitize(alias);
  const suffix = sanitize(memberName);
  const combined = `${prefix}__${suffix}`;
  if (combined.length <= 64) {
    return combined;
  }

  const hash = createHash('sha256').update(`${alias}::${memberName}`).digest('hex').slice(0, 8);
  const maxBaseLen = 64 - 1 - hash.length;
  return `${combined.slice(0, maxBaseLen)}_${hash}`;
}

function buildUniqueNamespacedName(
  usedNames: Set<string>,
  alias: string,
  memberName: string
): string {
  const base = buildNamespacedName(alias, memberName);
  if (!usedNames.has(base)) {
    usedNames.add(base);
    return base;
  }

  for (let attempt = 1; ; attempt += 1) {
    const hash = createHash('sha256')
      .update(`${alias}::${memberName}#${attempt}`)
      .digest('hex')
      .slice(0, 8);
    const maxBaseLen = 64 - 1 - hash.length;
    const candidate = `${base.slice(0, maxBaseLen)}_${hash}`;
    if (!usedNames.has(candidate)) {
      usedNames.add(candidate);
      return candidate;
    }
  }
}

export function buildNamespacedResourceUri(alias: string, originalUri: string): string {
  return `mcpforge://${encodeURIComponent(alias)}/resource?uri=${encodeURIComponent(originalUri)}`;
}

function buildInputSchemaFromJsonSchema(schema: Tool['inputSchema']): z.ZodType {
  try {
    return z.fromJSONSchema(schema as Parameters<typeof z.fromJSONSchema>[0]);
  } catch (err) {
    throw new MCPForgeError(
      'INVALID_INPUT',
      `Could not convert input schema for child tool: ${getErrorMessage(err)}`
    );
  }
}

function buildPromptArgsShape(
  prompt: Prompt
): Record<string, z.ZodString | z.ZodOptional<z.ZodString>> {
  const shape: Record<string, z.ZodString | z.ZodOptional<z.ZodString>> = {};
  for (const arg of prompt.arguments ?? []) {
    const base = arg.description ? z.string().describe(arg.description) : z.string();
    shape[arg.name] = arg.required ? base : base.optional();
  }
  return shape;
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new MCPForgeError('TIMEOUT', `${label} timed out after ${timeoutMs}ms`));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

async function paginateChildList<T>(
  label: string,
  maxItems: number,
  timeoutMs: number,
  fetchPage: (cursor?: string) => Promise<{ items: T[]; nextCursor?: string }>
): Promise<T[]> {
  const collected: T[] = [];
  let cursor: string | undefined;
  const seen = new Set<string>();

  do {
    const page = await withTimeout(fetchPage(cursor), timeoutMs, `Child ${label}`);
    collected.push(...page.items);
    cursor = page.nextCursor;
    if (cursor) {
      if (seen.has(cursor)) {
        throw new MCPForgeError('INTERNAL_ERROR', `Child ${label} returned a looping cursor`);
      }
      seen.add(cursor);
    }
    if (collected.length >= maxItems) {
      throw new MCPForgeError(
        'INTERNAL_ERROR',
        `Child ${label} exceeded the ${maxItems}-item pagination limit`
      );
    }
  } while (cursor);

  return collected;
}

export class Router {
  private readonly mcpServer: McpServer;
  private readonly toolCallTimeoutMs: number;
  private readonly maxCapabilityItems: number;
  private readonly maxConcurrentCalls: number;
  private activeProxiedCalls = 0;
  private readonly registeredByAlias = new Map<string, AliasRegistrations>();
  private readonly aliasQueues = new Map<string, Promise<void>>();

  constructor(mcpServer: McpServer, options: RouterOptions = {}) {
    this.mcpServer = mcpServer;
    this.toolCallTimeoutMs = options.toolCallTimeoutMs ?? DEFAULT_TOOL_CALL_TIMEOUT_MS;
    this.maxCapabilityItems = options.maxCapabilityItems ?? DEFAULT_MAX_CAPABILITY_ITEMS;
    this.maxConcurrentCalls = options.maxConcurrentCalls ?? DEFAULT_MAX_CONCURRENT_PROXIED_CALLS;
  }

  private async serializeAlias<T>(alias: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.aliasQueues.get(alias) ?? Promise.resolve();
    let release: (() => void) | undefined;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const next = previous.then(() => current);
    this.aliasQueues.set(alias, next);
    await previous;
    try {
      return await operation();
    } finally {
      release?.();
      if (this.aliasQueues.get(alias) === next) {
        this.aliasQueues.delete(alias);
      }
    }
  }

  private notifyCapabilitiesChanged(previous: RegisteredCounts, next: RegisteredCounts): void {
    if (!this.mcpServer.isConnected()) {
      return;
    }
    if (previous.tools > 0 || next.tools > 0) {
      this.mcpServer.sendToolListChanged();
    }
    if (previous.resources > 0 || next.resources > 0) {
      this.mcpServer.sendResourceListChanged();
    }
    if (previous.prompts > 0 || next.prompts > 0) {
      this.mcpServer.sendPromptListChanged();
    }
  }

  private async runBoundedCall<T>(operation: () => Promise<T>, label: string): Promise<T> {
    if (this.activeProxiedCalls >= this.maxConcurrentCalls) {
      throw new MCPForgeError(
        'RESOURCE_EXHAUSTED',
        `Maximum concurrent proxied calls (${this.maxConcurrentCalls}) reached while starting "${label}"`
      );
    }
    this.activeProxiedCalls += 1;
    try {
      return await operation();
    } finally {
      this.activeProxiedCalls -= 1;
    }
  }

  private getCounts(registrations: AliasRegistrations | undefined): RegisteredCounts {
    return {
      tools: registrations?.tools.length ?? 0,
      resources: registrations?.resources.length ?? 0,
      prompts: registrations?.prompts.length ?? 0,
    };
  }

  private registerToolsList(
    alias: string,
    client: Client,
    childTools: readonly Tool[]
  ): RegisteredTool[] {
    const registeredTools: RegisteredTool[] = [];
    const usedNames = new Set<string>();
    try {
      for (const tool of childTools) {
        const namespaced = buildUniqueNamespacedName(usedNames, alias, tool.name);
        const inputSchema = buildInputSchemaFromJsonSchema(tool.inputSchema);
        const registered = this.mcpServer.registerTool(
          namespaced,
          {
            title: tool.title,
            description: tool.description
              ? `[${alias}] ${tool.description}`
              : `[${alias}] ${tool.name}`,
            inputSchema,
            annotations: tool.annotations,
          },
          async (args, extra): Promise<CallToolResult> => {
            try {
              const rawArgs =
                args && typeof args === 'object' ? (args as Record<string, unknown>) : {};
              const result = await this.runBoundedCall(
                () =>
                  withTimeout(
                    client.callTool({ name: tool.name, arguments: rawArgs }, undefined, {
                      timeout: this.toolCallTimeoutMs,
                      signal: extra?.signal,
                    }),
                    this.toolCallTimeoutMs,
                    `Tool call "${namespaced}"`
                  ),
                `Tool call "${namespaced}"`
              );
              return result as CallToolResult;
            } catch (err) {
              log.error(
                { err, alias, tool: tool.name },
                'Error forwarding callTool to child server'
              );
              return formatToolErrorResult(err, `Proxied tool "${namespaced}" failed`);
            }
          }
        );
        registeredTools.push(registered);
      }
      return registeredTools;
    } catch (err) {
      removeKindRegistrations(registeredTools);
      throw err;
    }
  }

  private registerResourcesList(
    alias: string,
    client: Client,
    childResources: readonly Resource[]
  ): RegisteredResource[] {
    const registeredResources: RegisteredResource[] = [];
    const usedNames = new Set<string>();
    const usedUris = new Set<string>();
    try {
      for (const resource of childResources) {
        const baseUri = buildNamespacedResourceUri(alias, resource.uri);
        const namespacedUri = usedUris.has(baseUri) ? `${baseUri}&dup=${usedUris.size}` : baseUri;
        usedUris.add(namespacedUri);
        const namespacedName = buildUniqueNamespacedName(usedNames, alias, resource.name);
        const registered = this.mcpServer.registerResource(
          namespacedName,
          namespacedUri,
          {
            title: resource.title,
            description: resource.description
              ? `[${alias}] ${resource.description}`
              : `[${alias}] ${resource.uri}`,
            mimeType: resource.mimeType,
          },
          async (_uri, extra): Promise<ReadResourceResult> => {
            try {
              return await this.runBoundedCall(
                () =>
                  withTimeout(
                    client.readResource(
                      { uri: resource.uri },
                      {
                        timeout: this.toolCallTimeoutMs,
                        signal: extra?.signal,
                      }
                    ),
                    this.toolCallTimeoutMs,
                    `Resource read "${namespacedUri}"`
                  ),
                `Resource read "${namespacedUri}"`
              );
            } catch (err) {
              log.error(
                { err, alias, uri: resource.uri },
                'Error forwarding readResource to child server'
              );
              throw toMcpError(err);
            }
          }
        );
        registeredResources.push(registered);
      }
      return registeredResources;
    } catch (err) {
      removeKindRegistrations(registeredResources);
      throw err;
    }
  }

  private registerPromptsList(
    alias: string,
    client: Client,
    childPrompts: readonly Prompt[]
  ): RegisteredPrompt[] {
    const registeredPrompts: RegisteredPrompt[] = [];
    const usedNames = new Set<string>();
    try {
      for (const prompt of childPrompts) {
        const namespacedName = buildUniqueNamespacedName(usedNames, alias, prompt.name);
        const argsShape = buildPromptArgsShape(prompt);
        const registered = this.mcpServer.registerPrompt(
          namespacedName,
          {
            title: prompt.title,
            description: prompt.description
              ? `[${alias}] ${prompt.description}`
              : `[${alias}] ${prompt.name}`,
            argsSchema: argsShape,
          },
          async (args, extra): Promise<GetPromptResult> => {
            const stringArgs: Record<string, string> = {};
            if (args && typeof args === 'object') {
              for (const [k, v] of Object.entries(args)) {
                if (typeof v === 'string') {
                  stringArgs[k] = v;
                }
              }
            }
            try {
              return await this.runBoundedCall(
                () =>
                  withTimeout(
                    client.getPrompt(
                      {
                        name: prompt.name,
                        arguments: Object.keys(stringArgs).length > 0 ? stringArgs : undefined,
                      },
                      {
                        timeout: this.toolCallTimeoutMs,
                        signal: extra?.signal,
                      }
                    ),
                    this.toolCallTimeoutMs,
                    `Prompt get "${namespacedName}"`
                  ),
                `Prompt get "${namespacedName}"`
              );
            } catch (err) {
              log.error(
                { err, alias, prompt: prompt.name },
                'Error forwarding getPrompt to child server'
              );
              throw toMcpError(err);
            }
          }
        );
        registeredPrompts.push(registered);
      }
      return registeredPrompts;
    } catch (err) {
      removeKindRegistrations(registeredPrompts);
      throw err;
    }
  }

  private async fetchTools(client: Client): Promise<Tool[]> {
    return await paginateChildList(
      'tools/list',
      this.maxCapabilityItems,
      this.toolCallTimeoutMs,
      async (cursor) => {
        const res = await client.listTools(cursor ? { cursor } : undefined);
        return { items: res.tools, nextCursor: res.nextCursor };
      }
    );
  }

  private async fetchResources(client: Client): Promise<Resource[]> {
    return await paginateChildList(
      'resources/list',
      this.maxCapabilityItems,
      this.toolCallTimeoutMs,
      async (cursor) => {
        const res = await client.listResources(cursor ? { cursor } : undefined);
        return { items: res.resources, nextCursor: res.nextCursor };
      }
    );
  }

  private async fetchPrompts(client: Client): Promise<Prompt[]> {
    return await paginateChildList(
      'prompts/list',
      this.maxCapabilityItems,
      this.toolCallTimeoutMs,
      async (cursor) => {
        const res = await client.listPrompts(cursor ? { cursor } : undefined);
        return { items: res.prompts, nextCursor: res.nextCursor };
      }
    );
  }

  async registerServerCapabilities(alias: string, client: Client): Promise<RegisteredCounts> {
    return await this.serializeAlias(alias, async () => {
      const serverCaps = client.getServerCapabilities();
      const childTools =
        !serverCaps || serverCaps.tools !== undefined ? await this.fetchTools(client) : [];
      const childResources =
        serverCaps?.resources !== undefined ? await this.fetchResources(client) : [];
      const childPrompts = serverCaps?.prompts !== undefined ? await this.fetchPrompts(client) : [];

      const previous = this.registeredByAlias.get(alias);
      const prevCounts = this.getCounts(previous);
      if (previous) {
        removeRegistrations(previous);
        this.registeredByAlias.delete(alias);
      }

      const registrations: AliasRegistrations = {
        tools: [],
        resources: [],
        prompts: [],
      };

      try {
        registrations.tools = this.registerToolsList(alias, client, childTools);
        registrations.resources = this.registerResourcesList(alias, client, childResources);
        registrations.prompts = this.registerPromptsList(alias, client, childPrompts);
      } catch (err) {
        removeRegistrations(registrations);
        log.warn({ alias, err }, 'Failed to register child server capabilities');
        throw err;
      }

      this.registeredByAlias.set(alias, registrations);
      const nextCounts = this.getCounts(registrations);

      log.info({ alias, ...nextCounts }, 'Registered child server capabilities');
      this.notifyCapabilitiesChanged(prevCounts, nextCounts);
      return nextCounts;
    });
  }

  async refreshCapabilityKind(
    alias: string,
    client: Client,
    kind: CapabilityKind
  ): Promise<RegisteredCounts> {
    return await this.serializeAlias(alias, async () => {
      const existing = this.registeredByAlias.get(alias) ?? {
        tools: [],
        resources: [],
        prompts: [],
      };
      const prevCounts = this.getCounts(existing);

      if (kind === 'tools') {
        const childTools = await this.fetchTools(client);
        removeKindRegistrations(existing.tools);
        existing.tools = this.registerToolsList(alias, client, childTools);
      } else if (kind === 'resources') {
        const childResources = await this.fetchResources(client);
        removeKindRegistrations(existing.resources);
        existing.resources = this.registerResourcesList(alias, client, childResources);
      } else {
        const childPrompts = await this.fetchPrompts(client);
        removeKindRegistrations(existing.prompts);
        existing.prompts = this.registerPromptsList(alias, client, childPrompts);
      }

      this.registeredByAlias.set(alias, existing);
      const nextCounts = this.getCounts(existing);

      if (this.mcpServer.isConnected()) {
        if (kind === 'tools' && (prevCounts.tools > 0 || nextCounts.tools > 0)) {
          this.mcpServer.sendToolListChanged();
        } else if (kind === 'resources' && (prevCounts.resources > 0 || nextCounts.resources > 0)) {
          this.mcpServer.sendResourceListChanged();
        } else if (kind === 'prompts' && (prevCounts.prompts > 0 || nextCounts.prompts > 0)) {
          this.mcpServer.sendPromptListChanged();
        }
      }

      log.info({ alias, kind, ...nextCounts }, 'Refreshed child server capability subset');
      return nextCounts;
    });
  }

  unregisterServerCapabilities(alias: string, notify = true): RegisteredCounts {
    const existing = this.registeredByAlias.get(alias);
    if (!existing) {
      return { tools: 0, resources: 0, prompts: 0 };
    }

    removeRegistrations(existing);
    const counts = this.getCounts(existing);
    this.registeredByAlias.delete(alias);
    log.info({ alias, ...counts }, 'Unregistered child server capabilities');

    if (notify) {
      this.notifyCapabilitiesChanged(counts, { tools: 0, resources: 0, prompts: 0 });
    }
    return counts;
  }
}
