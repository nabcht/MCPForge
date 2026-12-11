import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { MCPForgeError, formatToolErrorResult, toMcpError } from '../src/utils/errors.js';
import { MCPFORGE_LOG_FILE } from '../src/utils/logger.js';

const DIST_ENTRY = path.resolve(process.cwd(), 'dist', 'index.js');

async function getFreePort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close();
        reject(new Error('Failed to acquire free port'));
        return;
      }
      const { port } = addr;
      srv.close(() => resolve(port));
    });
    srv.once('error', reject);
  });
}

describe('Milestone 1: Core Skeleton', () => {
  it('responds cleanly to an MCP initialize JSON-RPC request over stdio', async () => {
    const result = await new Promise<{
      stdoutLines: string[];
      stderr: string;
    }>((resolve, reject) => {
      const child = spawn(process.execPath, [DIST_ENTRY], {
        stdio: ['pipe', 'pipe', 'pipe'],
      });

      let stdoutBuffer = '';
      let stderrBuffer = '';
      let settled = false;

      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          child.kill('SIGTERM');
          reject(
            new Error(`Timed out waiting for stdio initialize response. stderr=${stderrBuffer}`)
          );
        }
      }, 5000);

      child.stdout.on('data', (chunk: Buffer) => {
        stdoutBuffer += chunk.toString('utf8');
        const lines = stdoutBuffer.split(/\r?\n/).filter((line) => line.trim().length > 0);
        if (lines.length > 0 && !settled) {
          settled = true;
          clearTimeout(timer);
          child.kill('SIGTERM');
          resolve({ stdoutLines: lines, stderr: stderrBuffer });
        }
      });

      child.stderr.on('data', (chunk: Buffer) => {
        stderrBuffer += chunk.toString('utf8');
      });

      child.on('error', (err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(err);
        }
      });

      const initRequest = {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'vitest-stdio-client', version: '1.0.0' },
        },
      };

      child.stdin.write(`${JSON.stringify(initRequest)}\n`);
    });

    expect(result.stdoutLines).toHaveLength(1);
    const firstLine = result.stdoutLines[0];
    expect(firstLine).toBeDefined();
    const parsed = JSON.parse(firstLine ?? '') as {
      jsonrpc: string;
      id: number;
      result: {
        protocolVersion: string;
        serverInfo: { name: string; version: string };
        capabilities: {
          tools?: { listChanged?: boolean };
          resources?: { listChanged?: boolean };
          prompts?: { listChanged?: boolean };
        };
      };
    };

    expect(parsed.jsonrpc).toBe('2.0');
    expect(parsed.id).toBe(1);
    expect(parsed.result.serverInfo.name).toBe('MCPForge');
    expect(parsed.result.serverInfo.version).toBe('1.0.0');
    expect(parsed.result.capabilities.tools?.listChanged).toBe(true);
    expect(parsed.result.capabilities.resources?.listChanged).toBe(true);
    expect(parsed.result.capabilities.prompts?.listChanged).toBe(true);
    expect(result.stderr.length).toBeGreaterThan(0);
    expect(fs.existsSync(MCPFORGE_LOG_FILE)).toBe(true);
  });

  it('supports --http --port <port> via StreamableHTTPServerTransport', async () => {
    const port = await getFreePort();
    const child = spawn(process.execPath, [DIST_ENTRY, '--http', '--port', String(port)], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdoutBuffer = '';
    let stderrBuffer = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdoutBuffer += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderrBuffer += chunk.toString('utf8');
    });

    try {
      const healthUrl = `http://127.0.0.1:${port}/health`;
      let healthy = false;
      for (let attempt = 0; attempt < 30; attempt += 1) {
        try {
          const res = await fetch(healthUrl);
          if (res.ok) {
            const data = (await res.json()) as { status: string; name: string };
            expect(data.status).toBe('ok');
            expect(data.name).toBe('MCPForge');
            healthy = true;
            break;
          }
        } catch {
          await new Promise((r) => setTimeout(r, 100));
        }
      }
      expect(healthy, `HTTP server failed to start. stderr=${stderrBuffer}`).toBe(true);

      const mcpRes = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-03-26',
            capabilities: {},
            clientInfo: { name: 'vitest-http-client', version: '1.0.0' },
          },
        }),
      });

      expect(mcpRes.status).toBe(200);
      expect(mcpRes.headers.get('mcp-session-id')).toBeTruthy();
      expect(stdoutBuffer).toBe('');
    } finally {
      child.kill('SIGTERM');
    }
  });

  it('formats domain and validation errors cleanly', () => {
    const domainErr = new MCPForgeError('NOT_FOUND', 'Server missing');
    const mcpErr = toMcpError(domainErr);
    expect(mcpErr.message).toContain('Server missing');

    const parsed = z.object({ query: z.string().min(3) }).safeParse({ query: 'a' });
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      const toolErr = formatToolErrorResult(parsed.error, 'Search failed');
      expect(toolErr.isError).toBe(true);
      expect(toolErr.content[0]).toMatchObject({
        type: 'text',
      });
    }
  });
});
