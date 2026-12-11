import { createHash } from 'node:crypto';
import type { SecretsStore } from './secrets-store.js';
import { validateSecretKey } from './secrets-store.js';
import type { ServerConfigEntry } from './state-store.js';
import { MCPForgeError } from '../utils/errors.js';

export const SECRET_REF_PREFIX = 'secret://';
export const REDACTED_VALUE = '***REDACTED***';

export function isSecretRef(value: string | undefined): value is string {
  return typeof value === 'string' && value.startsWith(SECRET_REF_PREFIX);
}

export function extractSecretKey(value: string): string | undefined {
  if (!isSecretRef(value)) {
    return undefined;
  }
  const key = value.slice(SECRET_REF_PREFIX.length);
  return key.length > 0 ? key : undefined;
}

/**
 * Produces a deterministic, collision-safe secret key matching SECRET_KEY_REGEX
 * even if the server alias begins with '_' or '-' or exceeds 128 characters.
 */
export function makeManagedSecretKey(
  alias: string,
  targetType: 'env' | 'header',
  targetName: string
): string {
  const raw = `${alias}.${targetType}.${targetName}`;
  let normalized = raw.replace(/[^A-Za-z0-9_.-]/g, '_');
  if (!/^[A-Za-z0-9]/.test(normalized)) {
    normalized = `s_${normalized}`;
  }
  if (normalized.length <= 128) {
    return validateSecretKey(normalized);
  }
  const hash = createHash('sha256').update(raw).digest('hex').slice(0, 8);
  const candidate = `${normalized.slice(0, 128 - 1 - hash.length)}_${hash}`;
  return validateSecretKey(candidate);
}

export interface PersistedSecretsResult {
  entry: ServerConfigEntry;
  changed: boolean;
}

/**
 * Moves any non-empty plaintext env/header values into SecretsStore and replaces
 * them in the config entry with `secret://<key>` references. Existing secret
 * references and empty placeholders are preserved.
 */
export async function persistEntrySecrets(
  alias: string,
  entry: ServerConfigEntry,
  secretsStore: SecretsStore
): Promise<PersistedSecretsResult> {
  let changed = false;

  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(entry.env ?? {})) {
    if (isSecretRef(value)) {
      env[name] = value;
    } else if (value) {
      const key = makeManagedSecretKey(alias, 'env', name);
      await secretsStore.set(key, value);
      await secretsStore.bind(key, { alias, targetType: 'env', targetName: name });
      env[name] = `${SECRET_REF_PREFIX}${key}`;
      changed = true;
    } else {
      env[name] = value;
    }
  }

  let headers: Record<string, string> | undefined;
  if (entry.headers) {
    headers = {};
    for (const [name, value] of Object.entries(entry.headers)) {
      if (isSecretRef(value)) {
        headers[name] = value;
      } else if (value) {
        const key = makeManagedSecretKey(alias, 'header', name);
        await secretsStore.set(key, value);
        await secretsStore.bind(key, { alias, targetType: 'header', targetName: name });
        headers[name] = `${SECRET_REF_PREFIX}${key}`;
        changed = true;
      } else {
        headers[name] = value;
      }
    }
    if (Object.keys(headers).length === 0) {
      headers = undefined;
    }
  }

  if (!changed) {
    return { entry, changed: false };
  }

  return {
    changed: true,
    entry: {
      ...entry,
      env,
      headers,
    },
  };
}

/**
 * Resolves `secret://<key>` references (and empty placeholders backed by a
 * matching SecretsStore binding) into runtime plaintext values without mutating
 * stored config.
 */
export async function resolveSecretMap(
  alias: string,
  values: Record<string, string> | undefined,
  targetType: 'env' | 'header',
  secretsStore: SecretsStore
): Promise<Record<string, string> | undefined> {
  if (!values) {
    return undefined;
  }

  const snapshot = await secretsStore.load();
  const resolved: Record<string, string> = {};

  for (const [name, value] of Object.entries(values)) {
    if (isSecretRef(value)) {
      const key = extractSecretKey(value);
      if (!key) {
        throw new MCPForgeError(
          'INVALID_INPUT',
          `Invalid empty secret reference for ${targetType} "${name}" on server "${alias}"`
        );
      }
      const secret = Object.prototype.hasOwnProperty.call(snapshot.secrets, key)
        ? snapshot.secrets[key]
        : undefined;
      if (secret === undefined) {
        throw new MCPForgeError(
          'NOT_FOUND',
          `Missing secret "${key}" for ${targetType} "${name}" on server "${alias}"`
        );
      }
      resolved[name] = secret;
    } else if (value === '') {
      const bound = await secretsStore.resolve(alias, targetType, name);
      if (bound !== undefined) {
        resolved[name] = bound;
      }
    } else {
      resolved[name] = value;
    }
  }

  return resolved;
}

/**
 * Redacts plaintext or empty credential fields while keeping non-secret
 * `secret://<key>` references visible for portable inspection/export.
 */
export function redactServerConfigEntry(entry: ServerConfigEntry): ServerConfigEntry {
  return {
    ...entry,
    env: Object.fromEntries(
      Object.entries(entry.env).map(([key, value]) => [
        key,
        isSecretRef(value) ? value : REDACTED_VALUE,
      ])
    ),
    headers: entry.headers
      ? Object.fromEntries(
          Object.entries(entry.headers).map(([key, value]) => [
            key,
            isSecretRef(value) ? value : REDACTED_VALUE,
          ])
        )
      : undefined,
  };
}
