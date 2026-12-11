#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { startHttpServer } from './server/http-transport.js';
import { createMCPForgeServer } from './server/MCPForge-server.js';
import { createComponentLogger, flushLogger } from './utils/logger.js';

const log = createComponentLogger('cli');

interface CliOptions {
  http: boolean;
  port: number;
  host: string;
  allowRemoteHttp: boolean;
  httpAuthToken?: string;
  tlsCertPath?: string;
  tlsKeyPath?: string;
  allowedOrigins: string[];
  maxSessions?: number;
}

function parseCliArgs(argv: readonly string[]): CliOptions {
  let useHttp = false;
  let port = 3000;
  let host = '127.0.0.1';
  let allowRemoteHttp = false;
  let httpAuthToken = process.env['MCPFORGE_HTTP_AUTH_TOKEN'];
  let tlsCertPath = process.env['MCPFORGE_TLS_CERT'];
  let tlsKeyPath = process.env['MCPFORGE_TLS_KEY'];
  const allowedOrigins: string[] = [];
  let maxSessions: number | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--http') {
      useHttp = true;
    } else if (arg === '--port') {
      const next = argv[i + 1];
      if (!next) {
        throw new Error('--port requires a numeric argument');
      }
      const parsed = Number.parseInt(next, 10);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
        throw new Error(`Invalid port number: ${next}`);
      }
      port = parsed;
      i += 1;
    } else if (arg?.startsWith('--port=')) {
      const value = arg.slice('--port='.length);
      const parsed = Number.parseInt(value, 10);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
        throw new Error(`Invalid port number: ${value}`);
      }
      port = parsed;
    } else if (arg === '--host') {
      const next = argv[i + 1];
      if (!next) {
        throw new Error('--host requires a hostname or IP argument');
      }
      host = next;
      i += 1;
    } else if (arg?.startsWith('--host=')) {
      host = arg.slice('--host='.length);
    } else if (arg === '--allow-remote-http') {
      allowRemoteHttp = true;
    } else if (arg === '--http-auth-token') {
      const next = argv[i + 1];
      if (!next) {
        throw new Error('--http-auth-token requires a token value');
      }
      httpAuthToken = next;
      i += 1;
    } else if (arg?.startsWith('--http-auth-token=')) {
      httpAuthToken = arg.slice('--http-auth-token='.length);
    } else if (arg === '--tls-cert') {
      const next = argv[i + 1];
      if (!next) throw new Error('--tls-cert requires a certificate path');
      tlsCertPath = next;
      i += 1;
    } else if (arg?.startsWith('--tls-cert=')) {
      tlsCertPath = arg.slice('--tls-cert='.length);
    } else if (arg === '--tls-key') {
      const next = argv[i + 1];
      if (!next) throw new Error('--tls-key requires a private-key path');
      tlsKeyPath = next;
      i += 1;
    } else if (arg?.startsWith('--tls-key=')) {
      tlsKeyPath = arg.slice('--tls-key='.length);
    } else if (arg === '--allowed-origin') {
      const next = argv[i + 1];
      if (!next) {
        throw new Error('--allowed-origin requires an origin URL');
      }
      allowedOrigins.push(next);
      i += 1;
    } else if (arg?.startsWith('--allowed-origin=')) {
      allowedOrigins.push(arg.slice('--allowed-origin='.length));
    } else if (arg === '--max-sessions') {
      const next = argv[i + 1];
      if (!next) {
        throw new Error('--max-sessions requires a positive integer');
      }
      const parsed = Number.parseInt(next, 10);
      if (!Number.isInteger(parsed) || parsed < 1) {
        throw new Error(`Invalid max-sessions value: ${next}`);
      }
      maxSessions = parsed;
      i += 1;
    }
  }

  return {
    http: useHttp,
    port,
    host,
    allowRemoteHttp,
    httpAuthToken,
    tlsCertPath,
    tlsKeyPath,
    allowedOrigins,
    maxSessions,
  };
}

async function startStdioServer(): Promise<() => Promise<void>> {
  const server = createMCPForgeServer();
  const transport = new StdioServerTransport();
  let closed = false;

  const shutdown = async () => {
    if (closed) {
      return;
    }
    closed = true;
    await server.close();
  };

  server.mcpServer.server.onclose = () => {
    void shutdown();
  };

  await server.connect(transport);
  log.info({ transport: 'stdio' }, 'MCPForge server listening on stdio');

  void server.connectAutoStartServers().catch((err: unknown) => {
    log.error({ err }, 'Error connecting auto-start servers');
  });

  return shutdown;
}

async function main(): Promise<void> {
  const options = parseCliArgs(process.argv.slice(2));
  const shutdown = options.http
    ? (
        await startHttpServer({
          host: options.host,
          port: options.port,
          allowRemoteHttp: options.allowRemoteHttp,
          authToken: options.httpAuthToken,
          tlsCertPath: options.tlsCertPath,
          tlsKeyPath: options.tlsKeyPath,
          allowedOrigins: options.allowedOrigins,
          maxSessions: options.maxSessions,
        })
      ).close
    : await startStdioServer();

  let shuttingDown = false;
  const handleSignal = (signal: string) => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    log.info({ signal }, 'Shutting down MCPForge server');
    void shutdown()
      .catch((err: unknown) => {
        log.error({ err }, 'Error during graceful shutdown');
      })
      .finally(() => {
        flushLogger();
        process.exit(0);
      });
  };

  process.on('SIGINT', () => handleSignal('SIGINT'));
  process.on('SIGTERM', () => handleSignal('SIGTERM'));
  process.on('exit', () => {
    flushLogger();
  });
}

main().catch((err: unknown) => {
  log.fatal({ err }, 'Fatal error starting MCPForge');
  flushLogger();
  process.exit(1);
});
