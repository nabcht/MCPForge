import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { MCPForgeError } from './errors.js';

interface LockOwner {
  hostname: string;
  pid: number;
  token: string;
}

export interface FileLockOptions {
  timeoutMs?: number;
  staleMs?: number;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_STALE_MS = 60_000;

function isLockOwner(value: unknown): value is LockOwner {
  if (!value || typeof value !== 'object') {
    return false;
  }
  const owner = value as Record<string, unknown>;
  return (
    typeof owner.hostname === 'string' &&
    typeof owner.pid === 'number' &&
    typeof owner.token === 'string'
  );
}

async function readLockOwner(lockPath: string): Promise<LockOwner | undefined> {
  try {
    const raw = await fs.readFile(path.join(lockPath, 'owner.json'), 'utf8');
    const parsed: unknown = JSON.parse(raw);
    return isLockOwner(parsed) ? parsed : undefined;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT' || err instanceof SyntaxError) {
      return undefined;
    }
    throw err;
  }
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function reclaimStaleLock(lockPath: string, staleMs: number): Promise<void> {
  let stats;
  try {
    stats = await fs.stat(lockPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return;
    }
    throw err;
  }

  if (Date.now() - stats.mtimeMs < staleMs) {
    return;
  }

  const owner = await readLockOwner(lockPath);
  if (owner && (owner.hostname !== os.hostname() || isProcessAlive(owner.pid))) {
    return;
  }

  const stalePath = `${lockPath}.stale.${randomUUID()}`;
  try {
    await fs.rename(lockPath, stalePath);
    await fs.rm(stalePath, { recursive: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw err;
    }
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function withFileLock<T>(
  filePath: string,
  operation: () => Promise<T>,
  options: FileLockOptions = {}
): Promise<T> {
  const lockPath = `${filePath}.lock`;
  const token = randomUUID();
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const staleMs = options.staleMs ?? DEFAULT_STALE_MS;
  const startedAt = Date.now();

  await fs.mkdir(path.dirname(filePath), { recursive: true });

  while (true) {
    try {
      await fs.mkdir(lockPath);
      try {
        await fs.writeFile(
          path.join(lockPath, 'owner.json'),
          JSON.stringify({ hostname: os.hostname(), pid: process.pid, token }),
          { flag: 'wx' }
        );
      } catch (err) {
        await fs.rm(lockPath, { recursive: true });
        throw err;
      }
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') {
        throw err;
      }

      await reclaimStaleLock(lockPath, staleMs);
      if (Date.now() - startedAt >= timeoutMs) {
        throw new MCPForgeError(
          'TIMEOUT',
          `Timed out waiting for file lock "${lockPath}" after ${timeoutMs}ms`
        );
      }
      await delay(50 + Math.floor(Math.random() * 50));
    }
  }

  try {
    return await operation();
  } finally {
    const owner = await readLockOwner(lockPath).catch(() => undefined);
    if (owner?.token === token) {
      await fs.rm(lockPath, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
    }
  }
}
