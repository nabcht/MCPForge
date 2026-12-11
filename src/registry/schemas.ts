import { z } from 'zod';

export const OFFICIAL_REGISTRY_META_KEY = 'io.modelcontextprotocol.registry/official' as const;

export const InputFormatSchema = z.enum(['string', 'number', 'boolean', 'filepath']);

export const InputSchema = z
  .object({
    choices: z.array(z.string()).nullish(),
    default: z.string().optional(),
    description: z.string().optional(),
    format: InputFormatSchema.optional(),
    isRequired: z.boolean().optional(),
    isSecret: z.boolean().optional(),
    placeholder: z.string().optional(),
    value: z.string().optional(),
  })
  .passthrough();

export const KeyValueInputSchema = InputSchema.extend({
  name: z.string(),
}).passthrough();

export const ArgumentSchema = InputSchema.extend({
  type: z.string(),
  name: z.string().optional(),
  isRepeated: z.boolean().optional(),
  valueHint: z.string().optional(),
  variables: z.record(z.string(), InputSchema).optional(),
}).passthrough();

export const TransportSchema = z
  .object({
    type: z.string(),
    url: z.string().optional(),
    headers: z.array(KeyValueInputSchema).nullish(),
    variables: z.record(z.string(), InputSchema).optional(),
  })
  .passthrough();

export const PackageSchema = z
  .object({
    registryType: z.string(),
    registryBaseUrl: z.string().optional(),
    identifier: z.string(),
    version: z.string().optional(),
    fileSha256: z.string().optional(),
    runtimeHint: z.string().optional(),
    transport: TransportSchema,
    runtimeArguments: z.array(ArgumentSchema).nullish(),
    packageArguments: z.array(ArgumentSchema).nullish(),
    environmentVariables: z.array(KeyValueInputSchema).nullish(),
  })
  .passthrough();

export const RepositorySchema = z
  .object({
    url: z.string().optional(),
    source: z.string().optional(),
    id: z.string().optional(),
    subfolder: z.string().optional(),
  })
  .passthrough();

export const IconSchema = z
  .object({
    src: z.string(),
    mimeType: z.string().optional(),
    sizes: z.array(z.string()).nullish(),
    theme: z.string().optional(),
  })
  .passthrough();

export const RegistryStatusSchema = z.enum(['active', 'deprecated', 'deleted']);

export const RegistryExtensionsSchema = z
  .object({
    status: RegistryStatusSchema,
    statusChangedAt: z.string(),
    publishedAt: z.string(),
    updatedAt: z.string().optional(),
    isLatest: z.boolean(),
    statusMessage: z.string().optional(),
  })
  .passthrough();

export const ResponseMetaSchema = z
  .object({
    [OFFICIAL_REGISTRY_META_KEY]: RegistryExtensionsSchema.optional(),
  })
  .passthrough();

export const ServerJsonSchema = z
  .object({
    $schema: z.string().optional(),
    name: z.string(),
    description: z.string(),
    title: z.string().optional(),
    version: z.string(),
    websiteUrl: z.string().optional(),
    repository: RepositorySchema.optional(),
    icons: z.array(IconSchema).nullish(),
    packages: z.array(PackageSchema).nullish(),
    remotes: z.array(TransportSchema).nullish(),
    _meta: z.record(z.string(), z.unknown()).optional(),
  })
  .passthrough();

export const ServerRecordSchema = z
  .object({
    server: ServerJsonSchema,
    _meta: ResponseMetaSchema.optional(),
  })
  .passthrough();

export const MetadataSchema = z
  .object({
    count: z.number().int().nonnegative(),
    nextCursor: z.string().optional(),
  })
  .passthrough();

export const ServerListResponseSchema = z
  .object({
    servers: z.array(ServerRecordSchema).nullable(),
    metadata: MetadataSchema,
  })
  .passthrough();

export type InputSpec = z.infer<typeof InputSchema>;
export type KeyValueInput = z.infer<typeof KeyValueInputSchema>;
export type ArgumentSpec = z.infer<typeof ArgumentSchema>;
export type TransportConfig = z.infer<typeof TransportSchema>;
export type PackageConfig = z.infer<typeof PackageSchema>;
export type RegistryStatus = z.infer<typeof RegistryStatusSchema>;
export type RegistryExtensions = z.infer<typeof RegistryExtensionsSchema>;
export type ServerJson = z.infer<typeof ServerJsonSchema>;
export type ServerRecord = z.infer<typeof ServerRecordSchema>;
export type ServerListResponse = z.infer<typeof ServerListResponseSchema>;

export type TransportFilter = 'stdio' | 'http' | 'all';

export interface EnvVarSummary {
  name: string;
  description?: string;
  isRequired: boolean;
  isSecret: boolean;
  default?: string;
}

export interface ServerSummary {
  name: string;
  title?: string;
  description: string;
  version: string;
  status: RegistryStatus | 'unknown';
  statusMessage?: string;
  isDeprecated: boolean;
  packageTypes: string[];
  remoteTypes: string[];
  requiredEnvVars: string[];
  envVars: EnvVarSummary[];
}

export interface ServerInspection extends ServerSummary {
  websiteUrl?: string;
  repositoryUrl?: string;
  packages: Array<{
    registryType: string;
    identifier: string;
    version?: string;
    runtimeHint?: string;
    transportType: string;
    suggestedCommand: string;
    runtimeArguments: ArgumentSpec[];
    packageArguments: ArgumentSpec[];
    environmentVariables: EnvVarSummary[];
  }>;
  remotes: Array<{
    type: string;
    url?: string;
    headers: EnvVarSummary[];
    variables: Record<string, InputSpec>;
  }>;
  warning?: string;
  fallbackVersionSuggested?: string;
}

export function getOfficialMeta(record: ServerRecord): RegistryExtensions | undefined {
  return record._meta?.[OFFICIAL_REGISTRY_META_KEY];
}

export function getServerStatus(record: ServerRecord): RegistryStatus | 'unknown' {
  return getOfficialMeta(record)?.status ?? 'unknown';
}

export function isServerDeprecated(record: ServerRecord): boolean {
  return getServerStatus(record) === 'deprecated';
}

export function isServerDeleted(record: ServerRecord): boolean {
  return getServerStatus(record) === 'deleted';
}

export function collectEnvVars(record: ServerRecord): EnvVarSummary[] {
  const seen = new Map<string, EnvVarSummary>();
  for (const pkg of record.server.packages ?? []) {
    for (const env of pkg.environmentVariables ?? []) {
      const existing = seen.get(env.name);
      const isRequired = Boolean(env.isRequired) || Boolean(existing?.isRequired);
      const isSecret = Boolean(env.isSecret) || Boolean(existing?.isSecret);
      seen.set(env.name, {
        name: env.name,
        description: env.description ?? existing?.description,
        isRequired,
        isSecret,
        default: env.default ?? existing?.default,
      });
    }
  }
  return [...seen.values()];
}

export function matchesTransportFilter(
  record: ServerRecord,
  filter: TransportFilter = 'all'
): boolean {
  if (filter === 'all') {
    return true;
  }

  const packages = record.server.packages ?? [];
  const remotes = record.server.remotes ?? [];

  if (filter === 'stdio') {
    return packages.some((pkg) => pkg.transport.type === 'stdio');
  }

  // filter === 'http'
  return (
    remotes.some((remote) => remote.type === 'streamable-http' || remote.type === 'sse') ||
    packages.some((pkg) => pkg.transport.type === 'streamable-http' || pkg.transport.type === 'sse')
  );
}

export function formatSuggestedPackageCommand(pkg: PackageConfig): string {
  const versionSuffix = pkg.version ? `@${pkg.version}` : '';
  switch (pkg.registryType) {
    case 'npm':
      return `npx -y ${pkg.identifier}${versionSuffix}`;
    case 'pypi':
      return pkg.version ? `uvx ${pkg.identifier}==${pkg.version}` : `uvx ${pkg.identifier}`;
    case 'oci':
      return `docker run -i --rm ${pkg.identifier}${pkg.version ? `:${pkg.version}` : ''}`;
    case 'nuget':
      return `dnx -y ${pkg.identifier}${versionSuffix}`;
    default:
      return `${pkg.runtimeHint ?? pkg.registryType} ${pkg.identifier}${versionSuffix}`.trim();
  }
}

export function summarizeServerRecord(record: ServerRecord): ServerSummary {
  const meta = getOfficialMeta(record);
  const status = meta?.status ?? 'unknown';
  const packages = record.server.packages ?? [];
  const remotes = record.server.remotes ?? [];
  const envVars = collectEnvVars(record);

  return {
    name: record.server.name,
    title: record.server.title,
    description: record.server.description,
    version: record.server.version,
    status,
    statusMessage: meta?.statusMessage,
    isDeprecated: status === 'deprecated',
    packageTypes: [...new Set(packages.map((pkg) => pkg.registryType))],
    remoteTypes: [...new Set(remotes.map((remote) => remote.type))],
    requiredEnvVars: envVars.filter((e) => e.isRequired).map((e) => e.name),
    envVars,
  };
}

export function inspectServerRecord(
  record: ServerRecord,
  fallbackVersionSuggested?: string
): ServerInspection {
  const summary = summarizeServerRecord(record);
  const packages = (record.server.packages ?? []).map((pkg) => ({
    registryType: pkg.registryType,
    identifier: pkg.identifier,
    version: pkg.version,
    runtimeHint: pkg.runtimeHint,
    transportType: pkg.transport.type,
    suggestedCommand: formatSuggestedPackageCommand(pkg),
    runtimeArguments: pkg.runtimeArguments ?? [],
    packageArguments: pkg.packageArguments ?? [],
    environmentVariables: (pkg.environmentVariables ?? []).map((env) => ({
      name: env.name,
      description: env.description,
      isRequired: Boolean(env.isRequired),
      isSecret: Boolean(env.isSecret),
      default: env.default,
    })),
  }));

  const remotes = (record.server.remotes ?? []).map((remote) => ({
    type: remote.type,
    url: remote.url,
    headers: (remote.headers ?? []).map((h) => ({
      name: h.name,
      description: h.description,
      isRequired: Boolean(h.isRequired),
      isSecret: Boolean(h.isSecret),
      default: h.default,
    })),
    variables: remote.variables ?? {},
  }));

  let warning: string | undefined;
  if (summary.status === 'deprecated') {
    const reason = summary.statusMessage ? ` (${summary.statusMessage})` : '';
    const fallbackNote = fallbackVersionSuggested
      ? ` Non-deprecated fallback version available: ${fallbackVersionSuggested}.`
      : '';
    warning = `Warning: Server "${summary.name}" version "${summary.version}" is marked deprecated${reason}.${fallbackNote}`;
  } else if (summary.status === 'deleted') {
    warning = `Warning: Server "${summary.name}" version "${summary.version}" is marked deleted in the registry.`;
  }

  return {
    ...summary,
    websiteUrl: record.server.websiteUrl,
    repositoryUrl: record.server.repository?.url,
    packages,
    remotes,
    warning,
    fallbackVersionSuggested,
  };
}
