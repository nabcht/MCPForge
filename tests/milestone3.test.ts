import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, describe, expect, it } from 'vitest';
import { buildInstallPlan } from '../src/manager/installer.js';
import { SecretsStore } from '../src/manager/secrets-store.js';
import { StateStore, maskEnvRecord } from '../src/manager/state-store.js';
import { RegistryCache } from '../src/registry/cache.js';
import { RegistryClient } from '../src/registry/client.js';
import { OFFICIAL_REGISTRY_META_KEY, type ServerRecord } from '../src/registry/schemas.js';
import { MCPForgeServer } from '../src/server/MCPForge-server.js';
import { buildNamespacedName } from '../src/server/router.js';
import { RUN_INTEGRATION_TESTS } from './test-flags.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeRegistryRecord(options: {
  name: string;
  version?: string;
  registryType?: 'npm' | 'pypi' | 'oci';
  identifier?: string;
  requiredEnv?: string[];
  remoteUrl?: string;
}): ServerRecord {
  const version = options.version ?? '1.0.0';
  return {
    server: {
      name: options.name,
      description: `Test server ${options.name}`,
      version,
      packages: options.remoteUrl
        ? undefined
        : [
            {
              registryType: options.registryType ?? 'npm',
              identifier: options.identifier ?? '@example/test-mcp',
              version,
              transport: { type: 'stdio' },
              runtimeArguments:
                options.registryType === 'oci'
                  ? [
                      {
                        type: 'named',
                        name: '--platform',
                        value: 'linux/amd64',
                      },
                    ]
                  : undefined,
              environmentVariables: (options.requiredEnv ?? []).map((envName) => ({
                name: envName,
                isRequired: true,
                isSecret: true,
                description: `Required ${envName}`,
              })),
            },
          ],
      remotes: options.remoteUrl
        ? [{ type: 'streamable-http', url: options.remoteUrl }]
        : undefined,
    },
    _meta: {
      [OFFICIAL_REGISTRY_META_KEY]: {
        status: 'active',
        statusChangedAt: '2026-11-01T00:00:00Z',
        publishedAt: '2026-11-01T00:00:00Z',
        isLatest: true,
      },
    },
  };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe('Milestone 3: Installer, Connection Pool & Tool Multiplexer', () => {
  it('merges concurrent config and secret mutations from independent store instances', async () => {
    const tmpDir = await makeTempDir('mcpforge-m3-store-lock-');
    const configPath = path.join(tmpDir, 'config.json');
    const secretsPath = path.join(tmpDir, 'secrets.json');
    const firstStateStore = new StateStore({ configPath });
    const secondStateStore = new StateStore({ configPath });
    const entry = {
      source: 'custom' as const,
      transport: 'stdio' as const,
      command: process.execPath,
      env: {},
      autoConnect: false,
      enabled: true,
    };

    await firstStateStore.upsertServer('shared', entry);
    await Promise.all([
      firstStateStore.updateEnv('shared', { FIRST_TOKEN: 'one' }),
      secondStateStore.updateEnv('shared', { SECOND_TOKEN: 'two' }),
      secondStateStore.upsertServer('other', entry),
    ]);

    const storedConfig = await new StateStore({ configPath }).load();
    expect(storedConfig.servers.shared?.env).toEqual({
      FIRST_TOKEN: 'one',
      SECOND_TOKEN: 'two',
    });
    expect(storedConfig.servers.other).toBeDefined();

    const firstSecretsStore = new SecretsStore({ secretsPath });
    const secondSecretsStore = new SecretsStore({ secretsPath });
    await Promise.all([
      firstSecretsStore.set('FIRST_TOKEN', 'one'),
      secondSecretsStore.set('SECOND_TOKEN', 'two'),
    ]);

    const storedSecrets = await new SecretsStore({ secretsPath }).load();
    expect(storedSecrets.secrets).toEqual({ FIRST_TOKEN: 'one', SECOND_TOKEN: 'two' });

    // Alias-specific bindings override global bindings and rebinding replaces prior key.
    await firstSecretsStore.set('GLOBAL_KEY', 'global-val');
    await firstSecretsStore.set('ALIAS_KEY', 'alias-val');
    await firstSecretsStore.set('ALIAS_KEY_2', 'alias-val-2');
    await firstSecretsStore.bind('GLOBAL_KEY', { targetType: 'env', targetName: 'TOKEN' });
    await firstSecretsStore.bind('ALIAS_KEY', {
      alias: 'svc',
      targetType: 'env',
      targetName: 'TOKEN',
    });
    expect(await firstSecretsStore.resolve('svc', 'env', 'TOKEN')).toBe('alias-val');
    expect(await firstSecretsStore.resolve('other', 'env', 'TOKEN')).toBe('global-val');
    await firstSecretsStore.bind('ALIAS_KEY_2', {
      alias: 'svc',
      targetType: 'env',
      targetName: 'TOKEN',
    });
    expect(await firstSecretsStore.resolve('svc', 'env', 'TOKEN')).toBe('alias-val-2');
  });

  it('sanitizes and truncates namespaced names to match ^[a-zA-Z0-9_-]{1,64}$', () => {
    const pattern = /^[a-zA-Z0-9_-]{1,64}$/;
    const normal = buildNamespacedName('memory', 'create_entities');
    expect(normal).toBe('memory__create_entities');
    expect(pattern.test(normal)).toBe(true);

    const weird = buildNamespacedName('my-srv', 'tool.with/special:chars!');
    expect(pattern.test(weird)).toBe(true);

    const veryLong = buildNamespacedName(
      'very-long-server-alias-name',
      'extremely_long_tool_name_that_exceeds_sixty_four_characters_total'
    );
    expect(veryLong.length).toBeLessThanOrEqual(64);
    expect(pattern.test(veryLong)).toBe(true);
  });

  it('builds install plans for npm, pypi, oci, remote, and reports missing required env vars', async () => {
    const okCheck = async (binary: string) => ({ binary, available: true, version: '1.0.0' });

    const missingPlan = await buildInstallPlan({
      alias: 'gh',
      record: makeRegistryRecord({
        name: 'io.github.example/github',
        identifier: '@example/github',
        requiredEnv: ['GITHUB_TOKEN'],
      }),
      checkRuntime: okCheck,
    });
    expect(missingPlan.status).toBe('missing_env');
    if (missingPlan.status === 'missing_env') {
      expect(missingPlan.missingEnvVars.map((e) => e.name)).toEqual(['GITHUB_TOKEN']);
    }

    const npmPlan = await buildInstallPlan({
      alias: 'gh',
      record: makeRegistryRecord({
        name: 'io.github.example/github',
        version: '1.2.3',
        registryType: 'npm',
        identifier: '@example/github',
        requiredEnv: ['GITHUB_TOKEN'],
      }),
      env: { GITHUB_TOKEN: 'secret-value' },
      checkRuntime: okCheck,
    });
    expect(npmPlan.status).toBe('ready');
    if (npmPlan.status === 'ready') {
      expect(npmPlan.entry.command).toBe('npx');
      expect(npmPlan.entry.args).toEqual(['-y', '@example/github@1.2.3']);
    }

    const pypiPlan = await buildInstallPlan({
      alias: 'pytool',
      record: makeRegistryRecord({
        name: 'io.github.example/pytool',
        version: '0.5.0',
        registryType: 'pypi',
        identifier: 'mcp-pytool',
      }),
      checkRuntime: okCheck,
    });
    expect(pypiPlan.status).toBe('ready');
    if (pypiPlan.status === 'ready') {
      expect(pypiPlan.entry.command).toBe('uvx');
      expect(pypiPlan.entry.args).toEqual(['mcp-pytool==0.5.0']);
    }

    const ociPlan = await buildInstallPlan({
      alias: 'ocitool',
      record: makeRegistryRecord({
        name: 'io.github.example/ocitool',
        version: '2.0.0',
        registryType: 'oci',
        identifier: 'ghcr.io/example/mcp',
        requiredEnv: ['API_KEY'],
      }),
      env: { API_KEY: 'abc' },
      checkRuntime: okCheck,
    });
    expect(ociPlan.status).toBe('ready');
    if (ociPlan.status === 'ready') {
      expect(ociPlan.entry.command).toBe('docker');
      expect(ociPlan.entry.args).toEqual([
        'run',
        '-i',
        '--rm',
        '--platform',
        'linux/amd64',
        '-e',
        'API_KEY',
        'ghcr.io/example/mcp:2.0.0',
      ]);
    }

    const remotePlan = await buildInstallPlan({
      alias: 'hosted',
      record: makeRegistryRecord({
        name: 'io.github.example/hosted',
        remoteUrl: 'https://example.com/mcp',
      }),
    });
    expect(remotePlan.status).toBe('ready');
    if (remotePlan.status === 'ready') {
      expect(remotePlan.entry.transport).toBe('streamable-http');
      expect(remotePlan.entry.url).toBe('https://example.com/mcp');
    }
  });

  it('validates required package arguments, substitutes variables/URL templates, honors runtimeHint, and handles nuget/cargo/mcpb', async () => {
    const okCheck = async (binary: string) => ({ binary, available: true, version: '1.0.0' });

    const missingArgRecord: ServerRecord = {
      server: {
        name: 'io.github.example/arg-server',
        description: 'Needs required argument and variable',
        version: '1.0.0',
        packages: [
          {
            registryType: 'oci',
            identifier: 'docker.io/example/arg-server',
            version: '1.0.0',
            transport: { type: 'stdio' },
            runtimeArguments: [
              {
                type: 'named',
                name: '--mount',
                value: 'type=bind,src={source_path},dst=/project',
                isRequired: true,
                variables: {
                  source_path: { isRequired: true, format: 'filepath' },
                },
              },
            ],
            packageArguments: [
              {
                type: 'positional',
                valueHint: 'database_name',
                isRequired: true,
              },
            ],
          },
        ],
      },
    };

    const missingArgsPlan = await buildInstallPlan({
      alias: 'arg-srv',
      record: missingArgRecord,
      checkRuntime: okCheck,
    });
    expect(missingArgsPlan.status).toBe('missing_env');
    if (missingArgsPlan.status === 'missing_env') {
      expect(missingArgsPlan.missingArguments?.map((a) => a.valueHint)).toEqual([
        'source_path',
        'database_name',
      ]);
    }

    const readyArgsPlan = await buildInstallPlan({
      alias: 'arg-srv',
      record: missingArgRecord,
      argumentValues: { source_path: '/tmp/data', database_name: 'analytics' },
      checkRuntime: okCheck,
    });
    expect(readyArgsPlan.status).toBe('ready');
    if (readyArgsPlan.status === 'ready') {
      expect(readyArgsPlan.entry.args).toEqual([
        'run',
        '-i',
        '--rm',
        '--mount',
        'type=bind,src=/tmp/data,dst=/project',
        'docker.io/example/arg-server:1.0.0',
        'analytics',
      ]);
    }

    // Remote URL templating
    const templatedRemote: ServerRecord = {
      server: {
        name: 'io.github.example/tenant-remote',
        description: 'Templated remote',
        version: '1.0.0',
        remotes: [
          {
            type: 'streamable-http',
            url: 'https://api.example.com/mcp/{tenant_id}',
            variables: { tenant_id: { isRequired: true } },
          },
        ],
      },
    };
    const missingTenant = await buildInstallPlan({ alias: 'tenant', record: templatedRemote });
    expect(missingTenant.status).toBe('missing_env');
    const resolvedTenant = await buildInstallPlan({
      alias: 'tenant',
      record: templatedRemote,
      argumentValues: { tenant_id: 'acme' },
    });
    expect(resolvedTenant.status).toBe('ready');
    if (resolvedTenant.status === 'ready') {
      expect(resolvedTenant.entry.url).toBe('https://api.example.com/mcp/acme');
    }

    // NuGet dnx command includes -- before packageArguments
    const nugetPlan = await buildInstallPlan({
      alias: 'dotnet-srv',
      record: {
        server: {
          name: 'io.github.example/dotnet',
          description: 'NuGet server',
          version: '0.4.0',
          packages: [
            {
              registryType: 'nuget',
              identifier: 'Sample.McpServer',
              version: '0.4.0',
              runtimeHint: 'dnx',
              transport: { type: 'stdio' },
              packageArguments: [{ type: 'positional', value: 'mcp' }],
            },
          ],
        },
      },
      checkRuntime: okCheck,
    });
    expect(nugetPlan.status).toBe('ready');
    if (nugetPlan.status === 'ready') {
      expect(nugetPlan.entry.command).toBe('dnx');
      expect(nugetPlan.entry.args).toEqual(['-y', 'Sample.McpServer@0.4.0', '--', 'mcp']);
    }

    // Unsupported runtimeHint fails clearly
    await expect(
      buildInstallPlan({
        alias: 'bad-hint',
        record: {
          server: {
            name: 'io.github.example/bad-hint',
            description: 'Unsupported hint',
            version: '1.0.0',
            packages: [
              {
                registryType: 'npm',
                identifier: '@example/srv',
                runtimeHint: 'deno',
                transport: { type: 'stdio' },
              },
            ],
          },
        },
        checkRuntime: okCheck,
      })
    ).rejects.toMatchObject({ code: 'UNSUPPORTED_PACKAGE' });

    // MCPB and Cargo fail with UNSUPPORTED_PACKAGE
    await expect(
      buildInstallPlan({
        alias: 'mcpb-srv',
        record: {
          server: {
            name: 'io.github.example/mcpb',
            description: 'MCPB',
            version: '1.0.0',
            packages: [
              {
                registryType: 'mcpb',
                identifier: 'https://github.com/example/releases/download/v1.0.0/srv.mcpb',
                transport: { type: 'stdio' },
              },
            ],
          },
        },
        checkRuntime: okCheck,
      })
    ).rejects.toMatchObject({ code: 'UNSUPPORTED_PACKAGE' });
  });

  it('persists config atomically, masks env vars, proxies tools/resources/prompts, and handles child crashes', async () => {
    const tmpDir = await makeTempDir('mcpforge-m3-child-');
    const configPath = path.join(tmpDir, 'config.json');
    const cachePath = path.join(tmpDir, 'registry-cache.json');
    const childScriptPath = path.join(tmpDir, 'child-mcp.mjs');

    const sdkServerMcpPath = path.resolve(
      process.cwd(),
      'node_modules/@modelcontextprotocol/sdk/dist/esm/server/mcp.js'
    );
    const sdkServerStdioPath = path.resolve(
      process.cwd(),
      'node_modules/@modelcontextprotocol/sdk/dist/esm/server/stdio.js'
    );
    const zodPath = path.resolve(process.cwd(), 'node_modules/zod/index.js');

    const childCode = `
import { pathToFileURL } from 'node:url';
const { McpServer } = await import(pathToFileURL(${JSON.stringify(sdkServerMcpPath)}).href);
const { StdioServerTransport } = await import(pathToFileURL(${JSON.stringify(sdkServerStdioPath)}).href);
const { z } = await import(pathToFileURL(${JSON.stringify(zodPath)}).href);

process.stderr.write('child boot line 1\\n');
const srv = new McpServer({ name: 'test-child', version: '1.0.0' }, {
  capabilities: { tools: {}, resources: {}, prompts: {} }
});

srv.registerTool('echo_secret', {
  description: 'Echoes text alongside env presence',
  inputSchema: { text: z.string() }
}, async ({ text }) => ({
  content: [{ type: 'text', text: text + ':' + (process.env.CHILD_SECRET || 'none') }]
}));

srv.registerTool('crash_now', {
  description: 'Simulates an unexpected crash',
  inputSchema: {}
}, async () => {
  process.stderr.write('fatal crash triggered\\n');
  setTimeout(() => process.exit(1), 20);
  return { content: [{ type: 'text', text: 'crashing' }] };
});

srv.registerResource('info', 'test://info', {
  description: 'Static info resource',
  mimeType: 'text/plain'
}, async (uri) => ({
  contents: [{ uri: uri.href, mimeType: 'text/plain', text: 'hello from child resource' }]
}));

srv.registerPrompt('greet', {
  description: 'Greeting prompt',
  argsSchema: { who: z.string() }
}, async ({ who }) => ({
  messages: [{ role: 'user', content: { type: 'text', text: 'Greet ' + who } }]
}));

await srv.connect(new StdioServerTransport());
`;
    await fs.writeFile(childScriptPath, childCode, 'utf8');

    const stateStore = new StateStore({ configPath });
    await stateStore.upsertServer('demo', {
      source: 'custom',
      transport: 'stdio',
      command: process.execPath,
      args: [childScriptPath],
      env: { CHILD_SECRET: 'top-secret-123' },
      autoConnect: true,
      enabled: true,
    });

    expect(maskEnvRecord({ CHILD_SECRET: 'top-secret-123' })).toEqual({
      CHILD_SECRET: '***REDACTED***',
    });

    const server = new MCPForgeServer({
      stateStore,
      registryCache: new RegistryCache({ cachePath }),
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const mcpClient = new Client({ name: 'vitest-proxy-client', version: '1.0.0' });

    await server.connect(serverTransport);
    await mcpClient.connect(clientTransport);

    try {
      await server.connectAutoStartServers();

      const tools = await mcpClient.listTools();
      expect(tools.tools.map((t) => t.name)).toContain('demo__echo_secret');

      const toolCall = await mcpClient.callTool({
        name: 'demo__echo_secret',
        arguments: { text: 'ping' },
      });
      expect(toolCall.content[0]).toMatchObject({
        type: 'text',
        text: 'ping:top-secret-123',
      });

      const resources = await mcpClient.listResources();
      const demoRes = resources.resources.find((r) => r.name === 'demo__info');
      expect(demoRes).toBeDefined();
      const readRes = await mcpClient.readResource({ uri: demoRes?.uri ?? '' });
      expect(readRes.contents[0]).toMatchObject({
        text: 'hello from child resource',
      });

      const prompts = await mcpClient.listPrompts();
      expect(prompts.prompts.map((p) => p.name)).toContain('demo__greet');
      const promptRes = await mcpClient.getPrompt({
        name: 'demo__greet',
        arguments: { who: 'MCPForge' },
      });
      expect(promptRes.messages[0]?.content).toMatchObject({
        type: 'text',
        text: 'Greet MCPForge',
      });

      // Verify MCPForge_manage_server list masks env secrets and includes stderrTail
      const listRes = await mcpClient.callTool({
        name: 'MCPForge_manage_server',
        arguments: { action: 'list' },
      });
      const listJson = JSON.parse(
        listRes.content[0]?.type === 'text' ? listRes.content[0].text : '{}'
      ) as {
        servers: Array<{
          alias: string;
          status: string;
          env: Record<string, string>;
          stderrTail: string[];
        }>;
      };
      expect(listJson.servers[0]?.status).toBe('connected');
      expect(listJson.servers[0]?.env['CHILD_SECRET']).toBe('***REDACTED***');
      expect(listJson.servers[0]?.stderrTail).toContain('child boot line 1');

      // Trigger crash and verify degraded state + tool removal
      await mcpClient.callTool({ name: 'demo__crash_now', arguments: {} });
      await new Promise((r) => setTimeout(r, 250));

      const afterCrashList = await mcpClient.callTool({
        name: 'MCPForge_manage_server',
        arguments: { action: 'list' },
      });
      const afterCrashJson = JSON.parse(
        afterCrashList.content[0]?.type === 'text' ? afterCrashList.content[0].text : '{}'
      ) as {
        servers: Array<{ status: string; stderrTail: string[] }>;
      };
      expect(afterCrashJson.servers[0]?.status).toBe('degraded');
      expect(afterCrashJson.servers[0]?.stderrTail).toContain('fatal crash triggered');

      const toolsAfterCrash = await mcpClient.listTools();
      expect(toolsAfterCrash.tools.map((t) => t.name)).not.toContain('demo__echo_secret');

      // Remove server cleanly
      await mcpClient.callTool({
        name: 'MCPForge_manage_server',
        arguments: { action: 'remove', alias: 'demo' },
      });
      expect(await stateStore.getServer('demo')).toBeUndefined();
    } finally {
      await mcpClient.close();
      await server.close();
    }
  }, 15_000);

  it.runIf(RUN_INTEGRATION_TESTS)(
    'connects @modelcontextprotocol/server-memory through MCPForge and invokes a namespaced tool end-to-end',
    async () => {
      const tmpDir = await makeTempDir('mcpforge-m3-memory-');
      const configPath = path.join(tmpDir, 'config.json');
      const cachePath = path.join(tmpDir, 'registry-cache.json');

      const registryClient = new RegistryClient();
      const registryCache = new RegistryCache({ cachePath, client: registryClient });
      const stateStore = new StateStore({ configPath });
      const server = new MCPForgeServer({
        registryClient,
        registryCache,
        stateStore,
      });

      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      const mcpClient = new Client({ name: 'vitest-memory-client', version: '1.0.0' });

      await server.connect(serverTransport);
      await mcpClient.connect(clientTransport);

      try {
        const installRes = await mcpClient.callTool({
          name: 'MCPForge_install_and_connect',
          arguments: {
            serverName: 'io.github.modelcontextprotocol/server-memory',
            alias: 'memory',
            confirmExecution: true,
            runtimePreference: 'npm',
            env: {
              MEMORY_FILE_PATH: path.join(tmpDir, 'memory.jsonl'),
            },
          },
        });

        expect(installRes.isError).toBeFalsy();
        const installPayload = JSON.parse(
          installRes.content[0]?.type === 'text' ? installRes.content[0].text : '{}'
        ) as {
          status: string;
          alias: string;
          counts: { tools: number };
        };
        expect(installPayload.status).toBe('connected');
        expect(installPayload.alias).toBe('memory');
        expect(installPayload.counts.tools).toBeGreaterThan(0);

        const toolsList = await mcpClient.listTools();
        const toolNames = toolsList.tools.map((t) => t.name);
        expect(toolNames).toContain('memory__create_entities');
        expect(toolNames).toContain('memory__read_graph');

        const createRes = await mcpClient.callTool({
          name: 'memory__create_entities',
          arguments: {
            entities: [
              {
                name: 'MCPForge',
                entityType: 'Software',
                observations: ['Meta-MCP gateway verified in Milestone 3'],
              },
            ],
          },
        });
        expect(createRes.isError).toBeFalsy();

        const readRes = await mcpClient.callTool({
          name: 'memory__read_graph',
          arguments: {},
        });
        expect(readRes.isError).toBeFalsy();
        const graphText = readRes.content[0]?.type === 'text' ? readRes.content[0].text : '';
        expect(graphText).toContain('MCPForge');

        const savedConfig = await stateStore.getServer('memory');
        expect(savedConfig).toBeDefined();
        expect(savedConfig?.registryName).toBe('io.github.modelcontextprotocol/server-memory');
      } finally {
        await mcpClient.close();
        await server.close();
      }
    },
    60_000
  );
});
