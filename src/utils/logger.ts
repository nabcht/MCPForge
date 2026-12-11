import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pino from 'pino';

export const MCPFORGE_HOME_DIR = path.join(os.homedir(), '.MCPForge');
export const MCPFORGE_LOG_DIR = path.join(MCPFORGE_HOME_DIR, 'logs');
export const MCPFORGE_LOG_FILE = path.join(MCPFORGE_LOG_DIR, 'MCPForge.log');

const VALID_LOG_LEVELS = new Set<pino.LevelWithSilent>([
  'fatal',
  'error',
  'warn',
  'info',
  'debug',
  'trace',
  'silent',
]);

function resolveLogLevel(): pino.LevelWithSilent {
  const raw = (
    process.env['MCPFORGE_LOG_LEVEL'] ??
    process.env['LOG_LEVEL'] ??
    'info'
  ).toLowerCase();
  if (VALID_LOG_LEVELS.has(raw as pino.LevelWithSilent)) {
    return raw as pino.LevelWithSilent;
  }
  return 'info';
}

function ensurePrivateDirectory(directory: string): void {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') {
    fs.chmodSync(directory, 0o700);
  }
}

function createLogStreams(level: pino.LevelWithSilent): pino.StreamEntry<pino.LevelWithSilent>[] {
  const stderrStream = pino.destination({ dest: 2, sync: true });
  const streams: pino.StreamEntry<pino.LevelWithSilent>[] = [{ level, stream: stderrStream }];
  let logFd: number | undefined;

  try {
    ensurePrivateDirectory(MCPFORGE_HOME_DIR);
    ensurePrivateDirectory(MCPFORGE_LOG_DIR);
    logFd = fs.openSync(MCPFORGE_LOG_FILE, 'a', 0o600);
    if (process.platform !== 'win32') {
      fs.chmodSync(MCPFORGE_LOG_FILE, 0o600);
    }
    const fileStream = pino.destination({
      dest: logFd,
      sync: false,
    });
    logFd = undefined;
    streams.push({ level, stream: fileStream });
  } catch (err) {
    if (logFd !== undefined) {
      try {
        fs.closeSync(logFd);
      } catch {
        // Preserve the original logger initialization error.
      }
    }
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(
      `[MCPForge] Warning: failed to initialize file logger at ${MCPFORGE_LOG_FILE}: ${message}\n`
    );
  }

  return streams;
}

const logLevel = resolveLogLevel();
const multistream = pino.multistream(createLogStreams(logLevel));

/**
 * Root application logger.
 * Strictly writes only to stderr and ~/.MCPForge/logs/MCPForge.log — NEVER stdout,
 * so stdio JSON-RPC framing is never corrupted.
 */
export const logger: pino.Logger = pino(
  {
    name: 'MCPForge',
    level: logLevel,
    timestamp: pino.stdTimeFunctions.isoTime,
  },
  multistream
);

export function createComponentLogger(component: string): pino.Logger {
  return logger.child({ component });
}

export function flushLogger(): void {
  try {
    multistream.flushSync();
  } catch {
    // Ignore flush errors during shutdown
  }
}
