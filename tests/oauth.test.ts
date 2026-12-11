import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import {
  getOAuthSecretKey,
  initializeOAuthClientState,
  MCPForgeOAuthClientProvider,
} from '../src/manager/oauth-client-provider.js';
import { SecretsStore } from '../src/manager/secrets-store.js';
import { StateStore } from '../src/manager/state-store.js';
import { MCPForgeServer } from '../src/server/MCPForge-server.js';
import { executeExportConfig, executeImportConfig } from '../src/tools/config-tools.js';

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void>> = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mcpforge-oauth-'));
  tempDirs.push(dir);
  return dir;
}

async function getAvailablePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Could not determine an available test port');
  }
  await new Promise<void>((resolve, reject) => {
    server.close((err) => {
      if (err) reject(err);
      else resolve();
    });
  });
  return address.port;
}

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('MCPForge OAuth client provider', () => {
  it('persists credentials and only accepts a callback with the matching state', async () => {
    const dir = await makeTempDir();
    const secretsStore = new SecretsStore({ secretsPath: path.join(dir, 'secrets.json') });
    const redirectPort = await getAvailablePort();
    await initializeOAuthClientState(secretsStore, 'remote', 'manual-client', 'client-secret');
    const stateStore = new StateStore({ configPath: path.join(dir, 'config.json') });
    await stateStore.upsertServer('remote', {
      source: 'custom',
      transport: 'streamable-http',
      url: 'https://example.test/mcp',
      env: {},
      oauth: { clientId: 'manual-client', scopes: ['tools'], redirectPort },
      autoConnect: false,
      enabled: true,
    });
    const gateway = new MCPForgeServer({ stateStore, secretsStore });
    cleanups.push(async () => gateway.close());

    const provider = new MCPForgeOAuthClientProvider(
      'remote',
      { clientId: 'manual-client', scopes: ['tools'], redirectPort },
      secretsStore
    );
    expect(await provider.clientInformation()).toMatchObject({
      client_id: 'manual-client',
      client_secret: 'client-secret',
    });

    await provider.saveTokens({
      access_token: 'access-token',
      refresh_token: 'refresh-token',
      token_type: 'Bearer',
      issuer: 'https://auth.example',
    });
    const reloadedProvider = new MCPForgeOAuthClientProvider(
      'remote',
      { clientId: 'manual-client', scopes: ['tools'], redirectPort },
      new SecretsStore({ secretsPath: path.join(dir, 'secrets.json') })
    );
    expect(await reloadedProvider.tokens()).toMatchObject({
      access_token: 'access-token',
      refresh_token: 'refresh-token',
      issuer: 'https://auth.example',
    });
    expect((await secretsStore.list()).keys).toContain(getOAuthSecretKey('remote'));
    const exported = await executeExportConfig(
      { includeCustomServers: false },
      { stateStore, secretsStore, connectionPool: gateway.connectionPool }
    );
    const exportedJson = JSON.stringify(exported);
    expect(exported.missingSecretPlaceholders).toContain(getOAuthSecretKey('remote'));
    expect(exportedJson).not.toContain('client-secret');
    expect(exportedJson).not.toContain('access-token');
    const changedOAuthBundle = {
      ...exported,
      servers: {
        ...exported.servers,
        remote: {
          ...exported.servers.remote,
          oauth: {
            clientId: 'different-client',
            scopes: ['tools'],
            redirectPort,
          },
        },
      },
    };
    const imported = await executeImportConfig(
      { bundleJson: JSON.stringify(changedOAuthBundle), autoConnect: false },
      { stateStore, secretsStore, connectionPool: gateway.connectionPool }
    );
    expect(imported.missingSecretPlaceholders).toContain(getOAuthSecretKey('remote'));

    const state = await provider.state();
    await provider.redirectToAuthorization(new URL('https://auth.example/authorize'));
    const authorizationCode = provider.waitForAuthorizationCode();
    const callbackUrl = new URL(provider.redirectUrl);
    callbackUrl.searchParams.set('state', 'incorrect-state');
    callbackUrl.searchParams.set('code', 'authorization-code');
    const rejectedCallback = await fetch(callbackUrl);
    expect(rejectedCallback.status).toBe(400);

    callbackUrl.searchParams.set('state', state);
    const acceptedCallback = await fetch(callbackUrl);
    expect(acceptedCallback.status).toBe(200);
    expect(await authorizationCode).toBe('authorization-code');
  });

  it('rejects insecure non-loopback authorization endpoints', async () => {
    const dir = await makeTempDir();
    const secretsStore = new SecretsStore({ secretsPath: path.join(dir, 'secrets.json') });
    const provider = new MCPForgeOAuthClientProvider(
      'remote',
      { clientId: 'manual-client', scopes: [], redirectPort: await getAvailablePort() },
      secretsStore
    );
    await provider.state();
    await expect(
      provider.redirectToAuthorization(new URL('http://auth.example/authorize'))
    ).rejects.toMatchObject({ code: 'SECURITY_VIOLATION' });
  });

  it('refuses OAuth over non-loopback HTTP endpoints without leaving a connecting status', async () => {
    const dir = await makeTempDir();
    const stateStore = new StateStore({ configPath: path.join(dir, 'config.json') });
    const secretsStore = new SecretsStore({ secretsPath: path.join(dir, 'secrets.json') });
    const gateway = new MCPForgeServer({ stateStore, secretsStore });
    cleanups.push(async () => gateway.close());
    await stateStore.upsertServer('remote', {
      source: 'custom',
      transport: 'streamable-http',
      url: 'http://example.test/mcp',
      env: {},
      oauth: { clientId: 'manual-client', scopes: [], redirectPort: await getAvailablePort() },
    });

    await expect(gateway.connectionPool.connectServer('remote')).rejects.toMatchObject({
      code: 'SECURITY_VIOLATION',
    });
    expect(await gateway.connectionPool.getAllStatuses()).toMatchObject([
      { alias: 'remote', status: 'disconnected' },
    ]);
  });

  it('finishes PKCE authorization and reconnects a protected remote MCP server', async () => {
    const dir = await makeTempDir();
    const serverPort = await getAvailablePort();
    const callbackPort = await getAvailablePort();
    const serverUrl = `http://127.0.0.1:${serverPort}`;
    const resourceUrl = `${serverUrl}/mcp`;
    let tokenRequest: URLSearchParams | undefined;
    let registrationRequests = 0;
    let remoteError: string | undefined;
    const httpServer = http.createServer((request, response) => {
      if (
        request.url === '/.well-known/oauth-protected-resource/mcp' ||
        request.url === '/.well-known/oauth-protected-resource'
      ) {
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(
          JSON.stringify({
            resource: resourceUrl,
            authorization_servers: [`${serverUrl}/`],
            scopes_supported: ['tools'],
          })
        );
        return;
      }
      if (request.url === '/.well-known/oauth-authorization-server') {
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(
          JSON.stringify({
            issuer: `${serverUrl}/`,
            authorization_endpoint: `${serverUrl}/oauth/authorize`,
            token_endpoint: `${serverUrl}/oauth/token`,
            registration_endpoint: `${serverUrl}/oauth/register`,
            response_types_supported: ['code'],
            grant_types_supported: ['authorization_code', 'refresh_token'],
            token_endpoint_auth_methods_supported: ['none'],
            code_challenge_methods_supported: ['S256'],
          })
        );
        return;
      }
      if (request.url === '/oauth/register') {
        registrationRequests += 1;
        response.writeHead(500);
        response.end();
        return;
      }
      if (request.url === '/oauth/token' && request.method === 'POST') {
        let body = '';
        request.setEncoding('utf8');
        request.on('data', (chunk: string) => {
          body += chunk;
        });
        request.on('end', () => {
          tokenRequest = new URLSearchParams(body);
          response.writeHead(200, { 'Content-Type': 'application/json' });
          response.end(
            JSON.stringify({
              access_token: 'oauth-access-token',
              refresh_token: 'oauth-refresh-token',
              token_type: 'Bearer',
              expires_in: 3600,
            })
          );
        });
        return;
      }
      if (request.url === '/mcp') {
        if (request.headers.authorization !== 'Bearer oauth-access-token') {
          response.writeHead(401, {
            'WWW-Authenticate': `Bearer resource_metadata="${serverUrl}/.well-known/oauth-protected-resource"`,
          });
          response.end();
          return;
        }
        if (request.method === 'GET') {
          response.writeHead(405);
          response.end();
          return;
        }
        let body = '';
        request.setEncoding('utf8');
        request.on('data', (chunk: string) => {
          body += chunk;
        });
        request.on('end', () => {
          let message: { id?: string | number; method?: string };
          try {
            message = JSON.parse(body) as { id?: string | number; method?: string };
          } catch (err) {
            remoteError = err instanceof Error ? err.message : String(err);
            response.writeHead(400);
            response.end();
            return;
          }
          if (message.method === 'notifications/initialized') {
            response.writeHead(202);
            response.end();
            return;
          }
          const result =
            message.method === 'initialize'
              ? {
                  protocolVersion: '2025-03-26',
                  capabilities: { tools: {} },
                  serverInfo: { name: 'oauth-test-server', version: '1.0.0' },
                }
              : message.method === 'tools/list'
                ? {
                    tools: [
                      {
                        name: 'hello',
                        description: 'Returns a greeting',
                        inputSchema: { type: 'object', properties: {} },
                      },
                    ],
                  }
                : {};
          response.writeHead(200, { 'Content-Type': 'application/json' });
          response.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }));
        });
        return;
      }
      response.writeHead(404);
      response.end();
    });
    await new Promise<void>((resolve, reject) => {
      httpServer.once('error', reject);
      httpServer.listen(serverPort, '127.0.0.1', resolve);
    });

    const stateStore = new StateStore({ configPath: path.join(dir, 'config.json') });
    const secretsStore = new SecretsStore({ secretsPath: path.join(dir, 'secrets.json') });
    const gateway = new MCPForgeServer({ stateStore, secretsStore });
    cleanups.push(async () => {
      await gateway.close();
      await new Promise<void>((resolve, reject) => {
        httpServer.close((err) => {
          if (err) reject(err);
          else resolve();
        });
      });
    });
    await stateStore.upsertServer('remote', {
      source: 'custom',
      transport: 'streamable-http',
      url: resourceUrl,
      env: {},
      oauth: { clientId: 'manual-client', scopes: ['tools'], redirectPort: callbackPort },
      autoConnect: false,
      enabled: true,
    });

    const authStatus = await gateway.connectionPool.connectServer('remote');
    expect(authStatus.status).toBe('authorization_required');
    expect(authStatus.authorizationUrl).toBeDefined();
    expect(authStatus.redirectUri).toBe(`http://127.0.0.1:${callbackPort}/oauth/callback`);

    const authorizationUrl = new URL(authStatus.authorizationUrl ?? '');
    expect(authorizationUrl.searchParams.get('code_challenge_method')).toBe('S256');
    expect(authorizationUrl.searchParams.get('client_id')).toBe('manual-client');
    const callbackUrl = new URL(authStatus.redirectUri ?? '');
    callbackUrl.searchParams.set('state', authorizationUrl.searchParams.get('state') ?? '');
    callbackUrl.searchParams.set('code', 'approved-code');
    const callbackResponse = await fetch(callbackUrl);
    expect(callbackResponse.status).toBe(200);

    let connected = false;
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const current = (await gateway.connectionPool.getAllStatuses()).find(
        (status) => status.alias === 'remote'
      );
      if (current?.status === 'connected') {
        connected = true;
        break;
      }
      if (current?.status === 'degraded') {
        throw new Error(
          `OAuth reconnect failed: ${current.lastError ?? 'unknown error'}; remote error=${remoteError ?? 'none'}`
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }

    expect(connected).toBe(true);
    expect(tokenRequest?.get('grant_type')).toBe('authorization_code');
    expect(tokenRequest?.get('code')).toBe('approved-code');
    expect(tokenRequest?.get('code_verifier')).toBeTruthy();
    expect(registrationRequests).toBe(0);
    const status = (await gateway.connectionPool.getAllStatuses()).find(
      (item) => item.alias === 'remote'
    );
    expect(status?.counts.tools).toBe(1);
    expect(status?.authorizationUrl).toBeUndefined();
    expect(remoteError).toBeUndefined();
  });
});
