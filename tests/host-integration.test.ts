import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import {
  StdioClientTransport,
  getDefaultEnvironment,
} from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterEach, describe, expect, it } from 'vitest';
import { RUN_INTEGRATION_TESTS } from './test-flags.js';

const tempDirs: string[] = [];

async function makeTempHome(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mcpforge-host-e2e-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe('Host Integration E2E (.cursor/mcp.json -> dist/index.js over stdio)', () => {
  it.runIf(RUN_INTEGRATION_TESTS)(
    'connects to built dist/index.js via host config, installs a registry server, and connects an explicit local server in the same session',
    async () => {
      const mcpConfigPath = path.resolve(process.cwd(), '.cursor', 'mcp.json');
      const rawConfig = await fs.readFile(mcpConfigPath, 'utf8');
      const parsedConfig = JSON.parse(rawConfig) as {
        mcpServers: {
          mcpforge: {
            command: string;
            args: string[];
          };
        };
      };

      const serverEntry = parsedConfig.mcpServers.mcpforge;
      expect(serverEntry.command).toBe('node');
      expect(path.resolve(serverEntry.args[0] ?? '')).toBe(
        path.resolve(process.cwd(), 'dist', 'index.js')
      );

      const isolatedHome = await makeTempHome();
      const localServerPath = path.join(isolatedHome, 'local-helper.mjs');
      const sdkServerMcpHref = pathToFileURL(
        path.resolve(process.cwd(), 'node_modules/@modelcontextprotocol/sdk/dist/esm/server/mcp.js')
      ).href;
      const sdkServerStdioHref = pathToFileURL(
        path.resolve(
          process.cwd(),
          'node_modules/@modelcontextprotocol/sdk/dist/esm/server/stdio.js'
        )
      ).href;
      const zodHref = pathToFileURL(path.resolve(process.cwd(), 'node_modules/zod/index.js')).href;

      await fs.writeFile(
        localServerPath,
        `
const { McpServer } = await import(${JSON.stringify(sdkServerMcpHref)});
const { StdioServerTransport } = await import(${JSON.stringify(sdkServerStdioHref)});
const { z } = await import(${JSON.stringify(zodHref)});

const srv = new McpServer({ name: 'host-local', version: '1.0.0' }, { capabilities: { tools: {} } });
srv.registerTool('reverse_text', {
  description: 'Reverse a string',
  inputSchema: { text: z.string() }
}, async ({ text }) => ({
  content: [{ type: 'text', text: text.split('').reverse().join('') }]
}));
await srv.connect(new StdioServerTransport());
`,
        'utf8'
      );

      const transport = new StdioClientTransport({
        command: serverEntry.command,
        args: serverEntry.args,
        env: {
          ...getDefaultEnvironment(),
          HOME: isolatedHome,
          USERPROFILE: isolatedHome,
        },
        stderr: 'pipe',
      });

      const hostStderr: string[] = [];
      transport.stderr?.on('data', (chunk: Buffer | string) => {
        hostStderr.push(typeof chunk === 'string' ? chunk : chunk.toString('utf8'));
      });

      const hostClient = new Client(
        { name: 'cursor-host-simulator', version: '1.0.0' },
        { capabilities: {} }
      );

      await hostClient.connect(transport);

      try {
        const initialTools = await hostClient.listTools();
        const initialNames = initialTools.tools.map((t) => t.name);
        expect(initialNames).toContain('MCPForge_install_and_connect');
        expect(initialNames).toContain('MCPForge_import_config');

        // 1. Install and use a Registry server (@modelcontextprotocol/server-memory)
        const installRes = await hostClient.callTool({
          name: 'MCPForge_install_and_connect',
          arguments: {
            serverName: 'io.github.modelcontextprotocol/server-memory',
            alias: 'memory',
            confirmExecution: true,
            runtimePreference: 'npm',
            env: {
              MEMORY_FILE_PATH: path.join(isolatedHome, 'memory.jsonl'),
            },
          },
        });
        expect(installRes.isError).toBeFalsy();

        const createEntityRes = await hostClient.callTool({
          name: 'memory__create_entities',
          arguments: {
            entities: [
              {
                name: 'HostTest',
                entityType: 'Verification',
                observations: ['Verified via .cursor/mcp.json stdio host'],
              },
            ],
          },
        });
        expect(createEntityRes.isError).toBeFalsy();

        const readGraphRes = await hostClient.callTool({
          name: 'memory__read_graph',
          arguments: {},
        });
        expect(readGraphRes.isError).toBeFalsy();
        const graphText =
          readGraphRes.content[0]?.type === 'text' ? readGraphRes.content[0].text : '';
        expect(graphText).toContain('HostTest');

        // 2. Import and connect an explicit local stdio server in the same live host session
        const importRes = await hostClient.callTool({
          name: 'MCPForge_import_config',
          arguments: {
            bundleJson: JSON.stringify({
              format: 'MCPForge-config',
              version: 1,
              servers: {
                'host-local': {
                  source: 'custom',
                  transport: 'stdio',
                  command: process.execPath,
                  args: [localServerPath],
                  env: {},
                  autoConnect: false,
                  enabled: true,
                },
              },
            }),
          },
        });
        expect(importRes.isError).toBeFalsy();

        const connectLocalRes = await hostClient.callTool({
          name: 'MCPForge_manage_server',
          arguments: { action: 'connect', alias: 'host-local', confirmExecution: true },
        });
        expect(connectLocalRes.isError).toBeFalsy();

        const reverseRes = await hostClient.callTool({
          name: 'host-local__reverse_text',
          arguments: { text: 'MCPForge' },
        });
        expect(reverseRes.isError).toBeFalsy();
        expect(reverseRes.content[0]).toMatchObject({
          type: 'text',
          text: 'egroFPCM',
        });

        // 3. Confirm both registry and explicit local tools coexist in host tools/list
        const combinedTools = await hostClient.listTools();
        const combinedNames = combinedTools.tools.map((t) => t.name);
        expect(combinedNames).toContain('memory__read_graph');
        expect(combinedNames).toContain('host-local__reverse_text');

        const manageRes = await hostClient.callTool({
          name: 'MCPForge_manage_server',
          arguments: { action: 'list' },
        });
        const managePayload = JSON.parse(
          manageRes.content[0]?.type === 'text' ? manageRes.content[0].text : '{}'
        ) as {
          count: number;
          servers: Array<{ alias: string; status: string }>;
        };
        expect(managePayload.count).toBe(2);
        expect(managePayload.servers.every((s) => s.status === 'connected')).toBe(true);
      } finally {
        await hostClient.close();
        await transport.close();
      }

      // Confirm MCPForge wrote logs to stderr rather than corrupting stdio framing
      expect(hostStderr.join('')).toContain('MCPForge server listening on stdio');
    },
    90_000
  );
});
