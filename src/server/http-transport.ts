import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { MCPForgeError, getErrorMessage } from '../utils/errors.js';
import { createComponentLogger } from '../utils/logger.js';
import { isLoopbackHostname } from '../utils/network-policy.js';
import {
  createMCPForgeServer,
  MCPFORGE_SERVER_NAME,
  MCPFORGE_SERVER_VERSION,
  type MCPForgeServer,
  type MCPForgeServerOptions,
} from './MCPForge-server.js';

const log = createComponentLogger('http-transport');

export const DEFAULT_MAX_HTTP_SESSIONS = 64;
export const DEFAULT_SESSION_IDLE_TIMEOUT_MS = 30 * 60 * 1000;

interface HttpSession {
  server: MCPForgeServer;
  transport: StreamableHTTPServerTransport;
  lastActivityAt: number;
}

export interface HttpServerOptions {
  host: string;
  port: number;
  allowRemoteHttp?: boolean;
  authToken?: string;
  tlsCertPath?: string;
  tlsKeyPath?: string;
  allowedOrigins?: string[];
  maxSessions?: number;
  sessionIdleTimeoutMs?: number;
  serverOptionsFactory?: () => MCPForgeServerOptions;
}

export interface StartedHttpServer {
  host: string;
  port: number;
  protocol: 'http' | 'https';
  authRequired: boolean;
  close: () => Promise<void>;
}

function writeJsonResponse(
  res: http.ServerResponse,
  statusCode: number,
  body: Record<string, unknown>,
  extraHeaders?: Record<string, string>
): void {
  res.writeHead(statusCode, { 'Content-Type': 'application/json', ...extraHeaders });
  res.end(JSON.stringify(body));
}

function extractHostHeaderHostname(hostHeader: string): string | undefined {
  const trimmed = hostHeader.trim();
  if (!trimmed) {
    return undefined;
  }
  try {
    return new URL(`http://${trimmed}`).hostname.toLowerCase();
  } catch {
    return undefined;
  }
}

function constantTimeTokenMatch(provided: string, expected: string): boolean {
  const providedDigest = createHash('sha256').update(provided, 'utf8').digest();
  const expectedDigest = createHash('sha256').update(expected, 'utf8').digest();
  return timingSafeEqual(providedDigest, expectedDigest);
}

function isOriginAllowed(
  originHeader: string,
  host: string,
  isLoopbackHost: boolean,
  allowedOrigins: readonly string[]
): boolean {
  let originUrl: URL;
  try {
    originUrl = new URL(originHeader);
  } catch {
    return false;
  }
  if (originUrl.protocol !== 'http:' && originUrl.protocol !== 'https:') {
    return false;
  }
  if (allowedOrigins.includes(originUrl.origin)) {
    return true;
  }
  if (isLoopbackHost) {
    return isLoopbackHostname(originUrl.hostname);
  }
  if (host === '0.0.0.0' || host === '::') {
    return false;
  }
  return originUrl.hostname.toLowerCase() === host.toLowerCase();
}

function isHostHeaderAllowed(
  hostHeader: string | undefined,
  host: string,
  isLoopbackHost: boolean
): boolean {
  if (!hostHeader) {
    return true;
  }
  const headerHostname = extractHostHeaderHostname(hostHeader);
  if (!headerHostname) {
    return false;
  }
  if (isLoopbackHost) {
    return isLoopbackHostname(headerHostname);
  }
  if (host === '0.0.0.0' || host === '::') {
    return true;
  }
  const normalizedConfigured =
    host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  return headerHostname === normalizedConfigured.toLowerCase();
}

export async function startHttpServer(options: HttpServerOptions): Promise<StartedHttpServer> {
  const { host, port } = options;
  const allowRemoteHttp = Boolean(options.allowRemoteHttp);
  const authToken = options.authToken?.trim() || undefined;
  const tlsCertPath = options.tlsCertPath?.trim();
  const tlsKeyPath = options.tlsKeyPath?.trim();
  const allowedOrigins = options.allowedOrigins ?? [];
  const maxSessions = options.maxSessions ?? DEFAULT_MAX_HTTP_SESSIONS;
  const sessionIdleTimeoutMs = options.sessionIdleTimeoutMs ?? DEFAULT_SESSION_IDLE_TIMEOUT_MS;
  const isLoopbackHost = isLoopbackHostname(host);

  if (!isLoopbackHost && !allowRemoteHttp) {
    throw new MCPForgeError(
      'SECURITY_VIOLATION',
      `Refusing to bind MCPForge HTTP to "${host}" without --allow-remote-http`
    );
  }
  if (!authToken) {
    throw new MCPForgeError(
      'SECURITY_VIOLATION',
      `Refusing to start MCPForge HTTP without an auth token (--http-auth-token or MCPFORGE_HTTP_AUTH_TOKEN)`
    );
  }
  const sessions = new Map<string, HttpSession>();

  const closeSession = async (sessionId: string): Promise<void> => {
    const existing = sessions.get(sessionId);
    if (!existing) {
      return;
    }
    sessions.delete(sessionId);
    await existing.transport.close().catch(() => undefined);
    await existing.server.close().catch(() => undefined);
  };

  const sweepTimer = setInterval(
    () => {
      const now = Date.now();
      for (const [sessionId, session] of sessions.entries()) {
        if (now - session.lastActivityAt > sessionIdleTimeoutMs) {
          log.info({ sessionId }, 'Expiring idle HTTP MCP session');
          void closeSession(sessionId);
        }
      }
    },
    Math.min(60_000, Math.max(1000, Math.floor(sessionIdleTimeoutMs / 2)))
  );
  sweepTimer.unref();

  let tlsCredentials: https.ServerOptions | undefined;
  if (tlsCertPath || tlsKeyPath) {
    if (!tlsCertPath || !tlsKeyPath) {
      throw new MCPForgeError(
        'INVALID_INPUT',
        '--tls-cert and --tls-key must be provided together'
      );
    }
    try {
      tlsCredentials = {
        cert: fs.readFileSync(tlsCertPath),
        key: fs.readFileSync(tlsKeyPath),
      };
    } catch (err) {
      throw new MCPForgeError(
        'INVALID_INPUT',
        `Could not read TLS certificate or key: ${getErrorMessage(err)}`
      );
    }
  }
  if (!isLoopbackHost && !tlsCredentials) {
    throw new MCPForgeError(
      'SECURITY_VIOLATION',
      'Refusing to expose MCPForge on a non-loopback host over unencrypted HTTP; provide --tls-cert and --tls-key'
    );
  }

  const requestHandler = (req: http.IncomingMessage, res: http.ServerResponse) => {
    void (async () => {
      if (!isHostHeaderAllowed(req.headers.host, host, isLoopbackHost)) {
        writeJsonResponse(res, 403, {
          jsonrpc: '2.0',
          error: { code: -32600, message: 'Host header rejected' },
          id: null,
        });
        return;
      }

      const origin = req.headers.origin;
      if (origin && !isOriginAllowed(origin, host, isLoopbackHost, allowedOrigins)) {
        writeJsonResponse(res, 403, {
          jsonrpc: '2.0',
          error: { code: -32600, message: 'Origin rejected' },
          id: null,
        });
        return;
      }

      const requestUrl = new URL(req.url ?? '/', `http://${req.headers.host ?? `${host}:${port}`}`);

      if (requestUrl.pathname === '/health' && req.method === 'GET') {
        writeJsonResponse(res, 200, {
          status: 'ok',
          name: MCPFORGE_SERVER_NAME,
          version: MCPFORGE_SERVER_VERSION,
          activeSessions: sessions.size,
        });
        return;
      }

      if (requestUrl.pathname !== '/mcp') {
        writeJsonResponse(res, 404, { error: 'Not Found' });
        return;
      }

      if (authToken) {
        const authHeader = req.headers.authorization;
        const match = typeof authHeader === 'string' ? /^Bearer\s+(.+)$/i.exec(authHeader) : null;
        const providedToken = match?.[1]?.trim();
        if (!providedToken || !constantTimeTokenMatch(providedToken, authToken)) {
          writeJsonResponse(
            res,
            401,
            {
              jsonrpc: '2.0',
              error: { code: -32001, message: 'Unauthorized' },
              id: null,
            },
            { 'WWW-Authenticate': 'Bearer' }
          );
          return;
        }
      }

      const rawSessionId = req.headers['mcp-session-id'];
      const sessionId = Array.isArray(rawSessionId) ? rawSessionId[0] : rawSessionId;

      if (sessionId) {
        const existing = sessions.get(sessionId);
        if (!existing) {
          writeJsonResponse(res, 404, {
            jsonrpc: '2.0',
            error: { code: -32001, message: `Session not found: ${sessionId}` },
            id: null,
          });
          return;
        }
        existing.lastActivityAt = Date.now();
        await existing.transport.handleRequest(req, res);
        return;
      }

      if (req.method !== 'POST') {
        writeJsonResponse(res, 400, {
          jsonrpc: '2.0',
          error: { code: -32000, message: 'Bad Request: mcp-session-id header is required' },
          id: null,
        });
        return;
      }

      if (sessions.size >= maxSessions) {
        writeJsonResponse(res, 503, {
          jsonrpc: '2.0',
          error: { code: -32000, message: `Maximum active HTTP sessions (${maxSessions}) reached` },
          id: null,
        });
        return;
      }

      const server = createMCPForgeServer(options.serverOptionsFactory?.());
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (newSessionId) => {
          sessions.set(newSessionId, { server, transport, lastActivityAt: Date.now() });
          log.info({ sessionId: newSessionId }, 'Initialized HTTP MCP session');
        },
        onsessionclosed: async (closedSessionId) => {
          const closed = sessions.get(closedSessionId);
          sessions.delete(closedSessionId);
          if (closed) {
            await closed.server.close();
          }
          log.info({ sessionId: closedSessionId }, 'Closed HTTP MCP session');
        },
      });

      transport.onclose = () => {
        if (transport.sessionId && sessions.has(transport.sessionId)) {
          const sid = transport.sessionId;
          sessions.delete(sid);
          void server.close();
        }
      };

      await server.connect(transport);
      void server.connectAutoStartServers().catch((err: unknown) => {
        log.error({ err }, 'Error connecting auto-start servers for HTTP session');
      });
      await transport.handleRequest(req, res);
    })().catch((err: unknown) => {
      log.error({ err }, 'Unhandled error processing HTTP request');
      if (!res.headersSent) {
        writeJsonResponse(res, 500, {
          jsonrpc: '2.0',
          error: { code: -32603, message: getErrorMessage(err) },
          id: null,
        });
      }
    });
  };

  const httpServer = tlsCredentials
    ? https.createServer(tlsCredentials, requestHandler)
    : http.createServer(requestHandler);

  await new Promise<void>((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(port, host, () => {
      httpServer.off('error', reject);
      resolve();
    });
  });

  const addr = httpServer.address();
  const actualPort = addr && typeof addr !== 'string' ? addr.port : port;

  log.info(
    {
      transport: 'streamable-http',
      host,
      port: actualPort,
      endpoint: `${tlsCredentials ? 'https' : 'http'}://${host}:${actualPort}/mcp`,
    },
    'MCPForge server listening over Streamable HTTP'
  );

  return {
    host,
    port: actualPort,
    protocol: tlsCredentials ? 'https' : 'http',
    authRequired: true,
    close: async () => {
      clearInterval(sweepTimer);
      for (const sessionId of [...sessions.keys()]) {
        await closeSession(sessionId);
      }
      await new Promise<void>((resolve, reject) => {
        httpServer.close((err) => {
          if (err) {
            reject(err);
            return;
          }
          resolve();
        });
      });
    },
  };
}
