import fs from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, describe, expect, it } from 'vitest';
import { validateRemoteUrl, validateServerAlias } from '../src/manager/installer.js';
import { makeManagedSecretKey } from '../src/manager/secret-refs.js';
import { SecretsStore } from '../src/manager/secrets-store.js';
import { StateStore } from '../src/manager/state-store.js';
import { RegistryCache } from '../src/registry/cache.js';
import { RegistryClient } from '../src/registry/client.js';
import { OFFICIAL_REGISTRY_META_KEY, type ServerRecord } from '../src/registry/schemas.js';
import { startHttpServer } from '../src/server/http-transport.js';
import { MCPForgeServer } from '../src/server/MCPForge-server.js';
import { DEFAULT_TOOL_CALL_TIMEOUT_MS } from '../src/server/router.js';
import { executeDiagnoseServer, executeUpgradeServer } from '../src/tools/advanced-tools.js';
import { executeExportConfig, executeImportConfig } from '../src/tools/config-tools.js';
import { executeManageServer } from '../src/tools/lifecycle-tools.js';
import { MCPForgeError } from '../src/utils/errors.js';
import {
  createPinnedFetch,
  isBlockedIpAddress,
  validateAndResolveRemoteUrl,
} from '../src/utils/network-policy.js';

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void>> = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function getFreePort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close();
        reject(new Error('Failed to determine free port'));
        return;
      }
      const { port } = addr;
      srv.close(() => resolve(port));
    });
    srv.once('error', reject);
  });
}

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe('Phase 5: Security Guardrails, Timeouts & Hardening', () => {
  it('writes config, secrets, and registry snapshots with owner-only permissions on POSIX', async () => {
    const tmpDir = await makeTempDir('mcpforge-sec-storage-');
    const configPath = path.join(tmpDir, 'config.json');
    const secretsPath = path.join(tmpDir, 'secrets.json');
    const cachePath = path.join(tmpDir, 'cache.json');

    await fs.writeFile(configPath, '{"version":"1.0.0","servers":{}}', { mode: 0o644 });
    await fs.writeFile(secretsPath, '{"version":1,"secrets":{},"bindings":[]}', { mode: 0o644 });
    await fs.writeFile(cachePath, '{"version":1,"servers":{}}', { mode: 0o644 });

    const stateStore = new StateStore({ configPath });
    await stateStore.upsertServer('local', {
      source: 'custom',
      transport: 'stdio',
      command: process.execPath,
      env: {},
      autoConnect: false,
      enabled: true,
    });
    const secretsStore = new SecretsStore({ secretsPath });
    await secretsStore.set('API_TOKEN', 'private-value');
    const cache = new RegistryCache({ cachePath });
    await cache.upsert([
      {
        server: {
          name: 'io.github.example/server',
          description: 'Test server',
          version: '1.0.0',
        },
        _meta: {
          [OFFICIAL_REGISTRY_META_KEY]: {
            status: 'active',
            statusChangedAt: '2026-12-01T00:00:00Z',
            publishedAt: '2026-12-01T00:00:00Z',
            isLatest: true,
          },
        },
      },
    ]);

    for (const filePath of [configPath, secretsPath, cachePath]) {
      const stats = await fs.stat(filePath);
      expect(stats.isFile()).toBe(true);
      if (process.platform !== 'win32') {
        expect(stats.mode & 0o777).toBe(0o600);
      }
    }
    await expect(secretsStore.get('API_TOKEN')).resolves.toBe('private-value');
  });

  it('defaults proxied tool call timeout to 30 seconds', () => {
    expect(DEFAULT_TOOL_CALL_TIMEOUT_MS).toBe(30_000);
  });

  it('rejects invalid server aliases and produces valid collision-safe secret keys', () => {
    expect(() => validateServerAlias('../evil')).toThrowError(MCPForgeError);
    expect(() => validateServerAlias('a/b')).toThrowError(MCPForgeError);
    expect(() => validateServerAlias('has space')).toThrowError(MCPForgeError);
    expect(() => validateServerAlias('')).toThrowError(MCPForgeError);

    expect(validateServerAlias('_leading-underscore')).toBe('_leading-underscore');
    const key = makeManagedSecretKey('_leading-underscore', 'env', 'API_TOKEN');
    expect(key).toMatch(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/);

    const longA = makeManagedSecretKey('alias-one', 'env', 'A'.repeat(140));
    const longB = makeManagedSecretKey('alias-one', 'env', `${'A'.repeat(139)}B`);
    expect(longA.length).toBeLessThanOrEqual(128);
    expect(longB.length).toBeLessThanOrEqual(128);
    expect(longA).not.toBe(longB);
  });

  it('blocks non-http/https, embedded credentials, and private/loopback/metadata IPs by default', async () => {
    expect(validateRemoteUrl('https://example.com/mcp').protocol).toBe('https:');
    expect(validateRemoteUrl('http://localhost:3000/mcp', { allowLoopback: true }).protocol).toBe(
      'http:'
    );
    expect(() => validateRemoteUrl('http://localhost:3000/mcp')).toThrowError(MCPForgeError);
    expect(() => validateRemoteUrl('https://user:pass@example.com/mcp')).toThrowError(
      MCPForgeError
    );
    expect(() => validateRemoteUrl('file:///etc/passwd')).toThrowError(MCPForgeError);
    expect(() => validateRemoteUrl('javascript:alert(1)')).toThrowError(MCPForgeError);

    expect(isBlockedIpAddress('127.0.0.1')).toBe(true);
    expect(isBlockedIpAddress('10.0.0.5')).toBe(true);
    expect(isBlockedIpAddress('172.16.0.1')).toBe(true);
    expect(isBlockedIpAddress('192.168.1.1')).toBe(true);
    expect(isBlockedIpAddress('169.254.169.254')).toBe(true);
    expect(isBlockedIpAddress('::1')).toBe(true);
    expect(isBlockedIpAddress('::ffff:127.0.0.1')).toBe(true);
    expect(isBlockedIpAddress('fe80::1')).toBe(true);
    expect(isBlockedIpAddress('93.184.216.34')).toBe(false);

    expect(isBlockedIpAddress('127.0.0.1', { allowLoopback: true })).toBe(false);
    expect(isBlockedIpAddress('169.254.169.254', { allowLoopback: true })).toBe(true);

    // Rejects DNS resolution that includes any private/loopback address alongside a public one.
    await expect(
      validateAndResolveRemoteUrl('https://dual.example.test/mcp', {
        lookupFn: async () => [
          { address: '93.184.216.34', family: 4 },
          { address: '10.0.0.12', family: 4 },
        ],
      })
    ).rejects.toMatchObject({ code: 'SECURITY_VIOLATION' });
  });

  it('pins resolved IP at connection time and revalidates redirect targets against SSRF', async () => {
    const port = await getFreePort();
    const server = http.createServer((req, res) => {
      if (req.url === '/redirect-private') {
        res.writeHead(302, { Location: `http://127.0.0.1:${port}/secret` });
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', resolve);
    });
    cleanups.push(
      () =>
        new Promise<void>((resolve, reject) => {
          server.close((err) => (err ? reject(err) : resolve()));
        })
    );

    // Verify createPinnedFetch pins the validated address without re-querying DNS on the socket,
    // and blocks DNS rebinding / redirects to private or metadata IPs.
    let lookupCalls = 0;
    const pinnedFetch = createPinnedFetch({
      allowLoopback: true,
      lookupFn: async (hostname) => {
        lookupCalls += 1;
        if (hostname === 'pinned.example.test') {
          if (lookupCalls === 1) {
            return [{ address: '127.0.0.1', family: 4 }];
          }
          // Second request simulates DNS rebinding to a private LAN IP.
          return [{ address: '10.0.0.5', family: 4 }];
        }
        return [{ address: '127.0.0.1', family: 4 }];
      },
    });

    // Request 1 succeeds against local server using non-existent hostname via pinned 127.0.0.1.
    const okRes = await pinnedFetch(`http://pinned.example.test:${port}/ok`);
    expect(okRes.status).toBe(200);
    await okRes.body?.cancel();
    expect(lookupCalls).toBe(1);

    // Request 2 sees rebound private IP and is rejected before opening any socket.
    await expect(pinnedFetch(`http://pinned.example.test:${port}/ok`)).rejects.toMatchObject({
      code: 'SECURITY_VIOLATION',
    });

    // Redirect to link-local metadata IP is blocked before following.
    const redirectServerPort = await getFreePort();
    const redirectServer = http.createServer((_req, res) => {
      res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data/' });
      res.end();
    });
    await new Promise<void>((resolve, reject) => {
      redirectServer.once('error', reject);
      redirectServer.listen(redirectServerPort, '127.0.0.1', resolve);
    });
    cleanups.push(
      () =>
        new Promise<void>((resolve, reject) => {
          redirectServer.close((err) => (err ? reject(err) : resolve()));
        })
    );

    const loopbackFetch = createPinnedFetch({ allowLoopback: true });
    await expect(
      loopbackFetch(`http://127.0.0.1:${redirectServerPort}/start`)
    ).rejects.toMatchObject({ code: 'SECURITY_VIOLATION' });
  });

  it('enforces HTTP exposure policy: non-loopback restrictions, Host/Origin checks, and Bearer auth', async () => {
    await expect(startHttpServer({ host: '127.0.0.1', port: 0 })).rejects.toMatchObject({
      code: 'SECURITY_VIOLATION',
    });

    await expect(
      startHttpServer({ host: '0.0.0.0', port: 0, allowRemoteHttp: false })
    ).rejects.toMatchObject({ code: 'SECURITY_VIOLATION' });

    await expect(
      startHttpServer({ host: '0.0.0.0', port: 0, allowRemoteHttp: true })
    ).rejects.toMatchObject({ code: 'SECURITY_VIOLATION' });

    const started = await startHttpServer({
      host: '127.0.0.1',
      port: 0,
      authToken: 'secret-gateway-token',
    });
    cleanups.push(started.close);

    const baseUrl = `http://127.0.0.1:${started.port}`;

    // Cross-origin request on loopback is rejected
    const badOriginRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        Origin: 'https://evil.example',
        Authorization: 'Bearer secret-gateway-token',
      },
      body: '{}',
    });
    expect(badOriginRes.status).toBe(403);

    // Missing Bearer auth is rejected
    const noAuthRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      body: '{}',
    });
    expect(noAuthRes.status).toBe(401);

    // Health check stays reachable
    const healthRes = await fetch(`${baseUrl}/health`);
    expect(healthRes.status).toBe(200);
  });

  it('requires review before connecting imported commands and redacts credential-like arguments', async () => {
    const tmpDir = await makeTempDir('mcpforge-sec-consent-');
    const stateStore = new StateStore({ configPath: path.join(tmpDir, 'config.json') });
    const secretsStore = new SecretsStore({ secretsPath: path.join(tmpDir, 'secrets.json') });
    const client = new RegistryClient({ fetchFn: async () => new Response('{}') });
    const cache = new RegistryCache({ cachePath: path.join(tmpDir, 'cache.json'), client });
    const gateway = new MCPForgeServer({
      stateStore,
      secretsStore,
      registryCache: cache,
      registryClient: client,
    });
    cleanups.push(() => gateway.close());

    await stateStore.upsertServer('review-me', {
      source: 'custom',
      transport: 'stdio',
      command: process.execPath,
      args: ['--api-token', 'sensitive-argument'],
      env: { API_KEY: 'sensitive-environment-value' },
      autoConnect: false,
      enabled: true,
    });

    const review = await executeManageServer(
      { alias: 'review-me', action: 'connect' },
      {
        client,
        cache,
        stateStore,
        connectionPool: gateway.connectionPool,
        secretsStore,
      }
    );
    expect(review).toMatchObject({
      status: 'review_required',
      executable: process.execPath,
      arguments: ['--api-token', '***REDACTED***'],
      environmentNames: ['API_KEY'],
    });
    expect(JSON.stringify(review)).not.toContain('sensitive-argument');
    expect(JSON.stringify(review)).not.toContain('sensitive-environment-value');
  });

  it('requires confirmation before importing auto-start servers', async () => {
    const tmpDir = await makeTempDir('mcpforge-sec-auto-connect-');
    const stateStore = new StateStore({ configPath: path.join(tmpDir, 'config.json') });
    const secretsStore = new SecretsStore({ secretsPath: path.join(tmpDir, 'secrets.json') });
    const cache = new RegistryCache({ cachePath: path.join(tmpDir, 'cache.json') });
    const gateway = new MCPForgeServer({ stateStore, secretsStore, registryCache: cache });
    cleanups.push(() => gateway.close());
    const bundleJson = JSON.stringify({
      format: 'MCPForge-config',
      version: 1,
      servers: {
        'auto-start': {
          source: 'custom',
          transport: 'stdio',
          command: process.execPath,
          args: [],
          env: {},
          autoConnect: true,
          enabled: true,
        },
      },
    });

    const review = await executeImportConfig(
      { bundleJson },
      {
        stateStore,
        secretsStore,
        connectionPool: gateway.connectionPool,
      }
    );
    expect(review).toMatchObject({
      status: 'review_required',
      autoConnectAliases: ['auto-start'],
    });
    await expect(stateStore.getServer('auto-start')).resolves.toBeUndefined();
  });

  it('preserves secret references across export/import, dry-run/failed upgrades, and diagnose_server', async () => {
    const tmpDir = await makeTempDir('mcpforge-sec-secrets-');
    const stateStore = new StateStore({ configPath: path.join(tmpDir, 'config.json') });
    const secretsStore = new SecretsStore({ secretsPath: path.join(tmpDir, 'secrets.json') });
    const cache = new RegistryCache({ cachePath: path.join(tmpDir, 'cache.json') });

    await secretsStore.set('custom_api_key', 'top-secret-header-value');
    await secretsStore.bind('custom_api_key', {
      alias: 'myapi',
      targetType: 'header',
      targetName: 'Authorization',
    });
    await stateStore.upsertServer('myapi', {
      source: 'registry',
      registryName: 'io.github.example/myapi',
      version: '1.0.0',
      transport: 'streamable-http',
      url: 'https://api.example.com/mcp',
      headers: { Authorization: 'secret://custom_api_key' },
      env: {},
      autoConnect: false,
      enabled: true,
    });

    const v2Record: ServerRecord = {
      server: {
        name: 'io.github.example/myapi',
        description: 'Remote API server',
        version: '2.0.0',
        remotes: [
          {
            type: 'streamable-http',
            url: 'https://api.example.com/v2/mcp',
            headers: [{ name: 'Authorization', isRequired: true, isSecret: true }],
          },
        ],
      },
      _meta: {
        [OFFICIAL_REGISTRY_META_KEY]: {
          status: 'active',
          statusChangedAt: '2026-12-01T00:00:00Z',
          publishedAt: '2026-12-01T00:00:00Z',
          isLatest: true,
        },
      },
    };
    const registryClient = new RegistryClient({
      fetchFn: async () =>
        new Response(JSON.stringify(v2Record), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
    });

    const gateway = new MCPForgeServer({
      stateStore,
      secretsStore,
      registryCache: cache,
      registryClient,
    });
    cleanups.push(() => gateway.close());

    // 1. Export redacts and lists actual secret key placeholder
    const bundle = await executeExportConfig(
      {},
      { stateStore, secretsStore, connectionPool: gateway.connectionPool }
    );
    expect(JSON.stringify(bundle)).not.toContain('top-secret-header-value');
    expect(bundle.missingSecretPlaceholders).toContain('custom_api_key');

    // 2. Re-importing a redacted bundle over an existing alias preserves secret:// reference
    const redactedBundle = {
      ...bundle,
      servers: {
        ...bundle.servers,
        myapi: {
          ...bundle.servers.myapi!,
          headers: { Authorization: '***REDACTED***' },
        },
      },
    };
    const reimportRes = await executeImportConfig(
      { bundleJson: JSON.stringify(redactedBundle), autoConnect: false },
      { stateStore, secretsStore, connectionPool: gateway.connectionPool }
    );
    expect(reimportRes.missingSecretPlaceholders).toEqual([]);
    const afterReimport = await stateStore.getServer('myapi');
    expect(afterReimport?.headers?.Authorization).toBe('secret://custom_api_key');

    // 3. Upgrade dryRun does not leak plaintext headers and does not mutate secretsStore
    const beforeSecrets = await secretsStore.load();
    const dryRunRes = await executeUpgradeServer(
      { alias: 'myapi', targetVersion: '2.0.0', dryRun: true },
      {
        stateStore,
        secretsStore,
        connectionPool: gateway.connectionPool,
        client: registryClient,
        cache,
      }
    );
    expect(JSON.stringify(dryRunRes)).not.toContain('top-secret-header-value');
    expect(await secretsStore.load()).toEqual(beforeSecrets);

    // 4. Failed upgrade rolls back config without writing plaintext secrets
    await expect(
      executeUpgradeServer(
        { alias: 'myapi', targetVersion: '2.0.0', dryRun: false },
        {
          stateStore,
          secretsStore,
          connectionPool: gateway.connectionPool,
          client: registryClient,
          cache,
          outboundLookupFn: async () => [{ address: '127.0.0.1', family: 4 }],
        }
      )
    ).rejects.toMatchObject({ code: 'CONNECTION_ERROR' });
    const rolledBack = await stateStore.getServer('myapi');
    expect(rolledBack?.version).toBe('1.0.0');
    expect(rolledBack?.headers?.Authorization).toBe('secret://custom_api_key');

    // 5. Diagnose detects missing secret:// target cleanly
    await secretsStore.delete('custom_api_key');
    const diagRes = await executeDiagnoseServer(
      { alias: 'myapi', probeEndpoint: false },
      {
        stateStore,
        secretsStore,
        connectionPool: gateway.connectionPool,
        client: registryClient,
        cache,
      }
    );
    const bindingsCheck = (
      diagRes.checks as Array<{ type: string; missingValues?: string[] }>
    ).find((c) => c.type === 'bindings');
    expect(bindingsCheck?.missingValues).toContain('Authorization');
  });

  it('masks env var secrets in MCPForge_manage_server(action="list") and times out hung proxied tool calls without freezing', async () => {
    const tmpDir = await makeTempDir('mcpforge-sec-timeout-');
    const configPath = path.join(tmpDir, 'config.json');
    const cachePath = path.join(tmpDir, 'registry-cache.json');
    const secretsPath = path.join(tmpDir, 'secrets.json');
    const childPath = path.join(tmpDir, 'hung-child.mjs');

    const sdkServerMcpHref = pathToFileURL(
      path.resolve(process.cwd(), 'node_modules/@modelcontextprotocol/sdk/dist/esm/server/mcp.js')
    ).href;
    const sdkServerStdioHref = pathToFileURL(
      path.resolve(process.cwd(), 'node_modules/@modelcontextprotocol/sdk/dist/esm/server/stdio.js')
    ).href;

    const childSource = `
const { McpServer } = await import(${JSON.stringify(sdkServerMcpHref)});
const { StdioServerTransport } = await import(${JSON.stringify(sdkServerStdioHref)});

const srv = new McpServer({ name: 'slow-child', version: '1.0.0' }, {
  capabilities: { tools: {} }
});

srv.registerTool('hang_forever', {
  description: 'Deliberately hangs longer than timeout'
}, async () => {
  await new Promise((resolve) => setTimeout(resolve, 10000));
  return { content: [{ type: 'text', text: 'late' }] };
});

srv.registerTool('fast_ping', {
  description: 'Responds immediately'
}, async () => ({
  content: [{ type: 'text', text: 'pong' }]
}));

await srv.connect(new StdioServerTransport());
`;
    await fs.writeFile(childPath, childSource, 'utf8');

    const stateStore = new StateStore({ configPath });
    const secretsStore = new SecretsStore({ secretsPath });
    await stateStore.upsertServer('slow', {
      source: 'custom',
      transport: 'stdio',
      command: process.execPath,
      args: [childPath],
      env: { API_TOKEN: 'super-secret-token', DB_PASS: 'hunter2' },
      autoConnect: true,
      enabled: true,
    });

    const server = new MCPForgeServer({
      stateStore,
      secretsStore,
      registryCache: new RegistryCache({ cachePath }),
      toolCallTimeoutMs: 250,
    });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const mcpClient = new Client({ name: 'vitest-security-client', version: '1.0.0' });

    await server.connect(serverTransport);
    await mcpClient.connect(clientTransport);

    try {
      await server.connectAutoStartServers();

      // Calling connect again on an already-connected alias must not deadlock.
      const reconnectStatus = await server.connectionPool.connectServer('slow');
      expect(reconnectStatus.status).toBe('connected');

      // Verify all exposed tool names obey MCP regex ^[a-zA-Z0-9_-]{1,64}$
      const tools = await mcpClient.listTools();
      for (const tool of tools.tools) {
        expect(tool.name).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
      }

      // Verify secret masking in list output
      const listRes = await mcpClient.callTool({
        name: 'MCPForge_manage_server',
        arguments: { action: 'list' },
      });
      const listText = listRes.content[0]?.type === 'text' ? listRes.content[0].text : '';
      expect(listText).not.toContain('super-secret-token');
      expect(listText).not.toContain('hunter2');
      expect(listText).toContain('***REDACTED***');

      // Verify hung tool times out quickly and returns isError: true
      const started = Date.now();
      const hungRes = await mcpClient.callTool({
        name: 'slow__hang_forever',
        arguments: {},
      });
      const elapsed = Date.now() - started;
      expect(hungRes.isError).toBe(true);
      expect(elapsed).toBeLessThan(3000);
      const hungText = hungRes.content[0]?.type === 'text' ? hungRes.content[0].text : '';
      expect(hungText.toLowerCase()).toContain('timed out');

      // Verify MCPForge remains responsive afterward
      const fastRes = await mcpClient.callTool({
        name: 'slow__fast_ping',
        arguments: {},
      });
      expect(fastRes.isError).toBeFalsy();
      expect(fastRes.content[0]).toMatchObject({ type: 'text', text: 'pong' });
    } finally {
      await mcpClient.close();
      await server.close();
    }
  }, 15_000);
});
