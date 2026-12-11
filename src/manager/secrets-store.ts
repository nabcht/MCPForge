import fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { writePrivateFileAtomically } from '../utils/atomic-file.js';
import { MCPForgeError, formatZodError } from '../utils/errors.js';
import { withFileLock } from '../utils/file-lock.js';
import { MCPFORGE_HOME_DIR } from '../utils/logger.js';

export const DEFAULT_SECRETS_PATH = path.join(MCPFORGE_HOME_DIR, 'secrets.json');
export const SECRET_KEY_REGEX = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;

export const SecretBindingSchema = z.object({
  alias: z.string().optional(),
  targetType: z.enum(['env', 'header']),
  targetName: z.string().min(1),
});

export const SecretsSnapshotSchema = z.object({
  version: z.literal(1),
  secrets: z.record(z.string(), z.string()).default({}),
  bindings: z
    .array(
      z.object({
        key: z.string(),
        targetType: z.enum(['env', 'header']),
        targetName: z.string().min(1),
        alias: z.string().optional(),
      })
    )
    .default([]),
});

export type SecretBinding = z.infer<typeof SecretBindingSchema>;
export type SecretsSnapshot = z.infer<typeof SecretsSnapshotSchema>;

export interface SecretsStoreOptions {
  secretsPath?: string;
}

export function validateSecretKey(key: string): string {
  const trimmed = key.trim();
  if (!SECRET_KEY_REGEX.test(trimmed)) {
    throw new MCPForgeError(
      'INVALID_INPUT',
      `Invalid secret key "${key}". Use letters, numbers, dots, underscores, or hyphens (1-128 characters).`
    );
  }
  return trimmed;
}

export function parseDotenv(content: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const normalized = line.startsWith('export ') ? line.slice(7).trim() : line;
    const separator = normalized.indexOf('=');
    if (separator <= 0) continue;
    const key = validateSecretKey(normalized.slice(0, separator).trim());
    let value = normalized.slice(separator + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    } else {
      value = value.replace(/\s+#.*$/, '').trim();
    }
    if (!value) continue;
    result[key] = value;
  }
  return result;
}

export class SecretsStore {
  readonly secretsPath: string;
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(options: SecretsStoreOptions = {}) {
    this.secretsPath = options.secretsPath ?? DEFAULT_SECRETS_PATH;
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.writeQueue.then(fn, fn);
    this.writeQueue = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  async load(): Promise<SecretsSnapshot> {
    try {
      const raw = await fs.readFile(this.secretsPath, 'utf8');
      const parsed = SecretsSnapshotSchema.safeParse(JSON.parse(raw) as unknown);
      if (!parsed.success) {
        throw new MCPForgeError(
          'INTERNAL_ERROR',
          `Invalid secrets schema at ${this.secretsPath}: ${formatZodError(parsed.error)}`
        );
      }
      return parsed.data;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return { version: 1, secrets: {}, bindings: [] };
      }
      if (err instanceof MCPForgeError) throw err;
      throw new MCPForgeError(
        'INTERNAL_ERROR',
        `Failed to read secrets from ${this.secretsPath}: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  private async save(snapshot: SecretsSnapshot): Promise<void> {
    const validated = SecretsSnapshotSchema.parse(snapshot);
    await writePrivateFileAtomically(this.secretsPath, JSON.stringify(validated, null, 2));
  }

  async get(key: string): Promise<string | undefined> {
    const safeKey = validateSecretKey(key);
    const snapshot = await this.load();
    return Object.prototype.hasOwnProperty.call(snapshot.secrets, safeKey)
      ? snapshot.secrets[safeKey]
      : undefined;
  }

  async set(key: string, value: string): Promise<void> {
    const safeKey = validateSecretKey(key);
    if (!value) throw new MCPForgeError('INVALID_INPUT', 'Secret value must not be empty');
    await this.enqueue(() =>
      withFileLock(this.secretsPath, async () => {
        const snapshot = await this.load();
        await this.save({ ...snapshot, secrets: { ...snapshot.secrets, [safeKey]: value } });
      })
    );
  }

  async update(
    key: string,
    updateValue: (currentValue: string | undefined) => string
  ): Promise<void> {
    const safeKey = validateSecretKey(key);
    await this.enqueue(() =>
      withFileLock(this.secretsPath, async () => {
        const snapshot = await this.load();
        const value = updateValue(snapshot.secrets[safeKey]);
        if (!value) throw new MCPForgeError('INVALID_INPUT', 'Secret value must not be empty');
        await this.save({ ...snapshot, secrets: { ...snapshot.secrets, [safeKey]: value } });
      })
    );
  }

  async delete(key: string): Promise<boolean> {
    const safeKey = validateSecretKey(key);
    return await this.enqueue(() =>
      withFileLock(this.secretsPath, async () => {
        const snapshot = await this.load();
        if (!Object.prototype.hasOwnProperty.call(snapshot.secrets, safeKey)) return false;
        const secrets = { ...snapshot.secrets };
        delete secrets[safeKey];
        await this.save({
          ...snapshot,
          secrets,
          bindings: snapshot.bindings.filter((binding) => binding.key !== safeKey),
        });
        return true;
      })
    );
  }

  async importDotenv(dotenvPath: string): Promise<string[]> {
    const content = await fs.readFile(dotenvPath, 'utf8').catch((err) => {
      throw new MCPForgeError(
        'NOT_FOUND',
        `Could not read dotenv file "${dotenvPath}": ${err instanceof Error ? err.message : String(err)}`
      );
    });
    const values = parseDotenv(content);
    await this.enqueue(() =>
      withFileLock(this.secretsPath, async () => {
        const snapshot = await this.load();
        await this.save({ ...snapshot, secrets: { ...snapshot.secrets, ...values } });
      })
    );
    return Object.keys(values);
  }

  async bind(key: string, binding: SecretBinding): Promise<void> {
    const safeKey = validateSecretKey(key);
    const alias = binding.alias?.trim() || undefined;
    const targetName = binding.targetName.trim();
    if (!targetName) throw new MCPForgeError('INVALID_INPUT', 'targetName must not be empty');
    await this.enqueue(() =>
      withFileLock(this.secretsPath, async () => {
        const snapshot = await this.load();
        if (!snapshot.secrets[safeKey]) {
          throw new MCPForgeError('NOT_FOUND', `Secret "${safeKey}" is not stored`);
        }
        // Replace any prior binding targeting the same (alias, targetType, targetName)
        // so rebinding a different key does not leave stale duplicate bindings.
        const bindings = snapshot.bindings.filter(
          (item) =>
            !(
              item.targetType === binding.targetType &&
              item.targetName === targetName &&
              item.alias === alias
            )
        );
        bindings.push({ key: safeKey, ...binding, alias, targetName });
        await this.save({ ...snapshot, bindings });
      })
    );
  }

  async unbindAlias(alias: string): Promise<void> {
    const trimmed = alias.trim();
    await this.enqueue(() =>
      withFileLock(this.secretsPath, async () => {
        const snapshot = await this.load();
        const bindings = snapshot.bindings.filter((item) => item.alias !== trimmed);
        if (bindings.length === snapshot.bindings.length) {
          return;
        }
        await this.save({ ...snapshot, bindings });
      })
    );
  }

  async list(): Promise<{ keys: string[]; bindings: SecretsSnapshot['bindings'] }> {
    const snapshot = await this.load();
    return {
      keys: Object.keys(snapshot.secrets).sort(),
      bindings: snapshot.bindings.map((binding) => ({ ...binding })),
    };
  }

  async resolve(
    alias: string,
    targetType: 'env' | 'header',
    targetName: string
  ): Promise<string | undefined> {
    const snapshot = await this.load();
    const aliasSpecific = snapshot.bindings.find(
      (item) =>
        item.targetType === targetType && item.targetName === targetName && item.alias === alias
    );
    const binding =
      aliasSpecific ??
      snapshot.bindings.find(
        (item) =>
          item.targetType === targetType &&
          item.targetName === targetName &&
          item.alias === undefined
      );
    return binding ? snapshot.secrets[binding.key] : undefined;
  }
}
