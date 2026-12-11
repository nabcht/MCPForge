import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  inspectServerWithInspectorCli,
  resolveInspectorLauncherPath,
} from '../src/utils/inspector.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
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

describe('MCP Inspector CLI Integration', () => {
  it('resolves the installed @modelcontextprotocol/inspector launcher', () => {
    const launcher = resolveInspectorLauncherPath();
    expect(launcher).toBeDefined();
    expect(launcher).toContain('@modelcontextprotocol');
  });

  it('verifies a stdio MCP server via inspectServerWithInspectorCli (--cli --method tools/list --strict --format json)', async () => {
    const tmpDir = await makeTempDir('mcpforge-inspector-test-');
    const serverPath = path.join(tmpDir, 'sample-server.mjs');

    const sdkServerMcpHref = pathToFileURL(
      path.resolve(process.cwd(), 'node_modules/@modelcontextprotocol/sdk/dist/esm/server/mcp.js')
    ).href;
    const sdkServerStdioHref = pathToFileURL(
      path.resolve(process.cwd(), 'node_modules/@modelcontextprotocol/sdk/dist/esm/server/stdio.js')
    ).href;
    const zodHref = pathToFileURL(path.resolve(process.cwd(), 'node_modules/zod/index.js')).href;

    const code = `
const { McpServer } = await import(${JSON.stringify(sdkServerMcpHref)});
const { StdioServerTransport } = await import(${JSON.stringify(sdkServerStdioHref)});
const { z } = await import(${JSON.stringify(zodHref)});

const srv = new McpServer({ name: 'inspector-sample', version: '1.0.0' }, {
  capabilities: { tools: {} }
});

srv.registerTool('add_numbers', {
  description: 'Add two numbers',
  inputSchema: {
    a: z.number().describe('First number'),
    b: z.number().describe('Second number')
  }
}, async ({ a, b }) => ({
  content: [{ type: 'text', text: String(a + b) }]
}));

await srv.connect(new StdioServerTransport());
`;
    await fs.writeFile(serverPath, code, 'utf8');

    const verification = await inspectServerWithInspectorCli(process.execPath, [serverPath], {
      method: 'tools/list',
      strict: true,
      timeoutMs: 15_000,
    });

    expect(verification.tools).toEqual(['add_numbers']);
    expect(verification.schemaErrors).toBe(0);
    expect(verification.schemaWarnings).toBe(0);
    expect(verification.durationMs).toBeGreaterThan(0);
  }, 20_000);

  it('passes MCP Inspector --strict on MCPForge itself with 0 errors and 0 warnings', async () => {
    const isolatedHome = await makeTempDir('mcpforge-inspector-home-');
    const tsxCli = path.resolve(process.cwd(), 'node_modules/tsx/dist/cli.mjs');
    const srcEntry = path.resolve(process.cwd(), 'src/index.ts');

    const verification = await inspectServerWithInspectorCli(process.execPath, [tsxCli, srcEntry], {
      method: 'tools/list',
      strict: true,
      timeoutMs: 15_000,
      env: {
        HOME: isolatedHome,
        USERPROFILE: isolatedHome,
      },
    });

    expect(verification.tools).toEqual([
      'MCPForge_search_registry',
      'MCPForge_inspect_server',
      'MCPForge_install_and_connect',
      'MCPForge_manage_server',
      'MCPForge_manage_secrets',
      'MCPForge_diagnose_server',
      'MCPForge_upgrade_server',
      'MCPForge_export_config',
      'MCPForge_import_config',
    ]);
    expect(verification.schemaErrors).toBe(0);
    expect(verification.schemaWarnings).toBe(0);
  }, 20_000);
});
