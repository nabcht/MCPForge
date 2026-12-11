import { execa } from 'execa';
import type {
  ArgumentSpec,
  InputSpec,
  KeyValueInput,
  PackageConfig,
  ServerRecord,
  TransportConfig,
} from '../registry/schemas.js';
import { MCPForgeError } from '../utils/errors.js';
import { createComponentLogger } from '../utils/logger.js';
import { validateRemoteUrlSyntax } from '../utils/network-policy.js';
import type { ServerConfigEntry } from './state-store.js';

const log = createComponentLogger('installer');

export type RuntimePreference = 'npm' | 'pypi' | 'oci' | 'remote' | 'nuget' | 'cargo';

export interface MissingEnvVar {
  name: string;
  description?: string;
  isSecret: boolean;
}

export interface RuntimeCheckResult {
  binary: string;
  available: boolean;
  version?: string;
  error?: string;
}

export interface InstallPlanOptions {
  alias: string;
  record: ServerRecord;
  args?: string[];
  env?: Record<string, string>;
  headers?: Record<string, string>;
  runtimePreference?: RuntimePreference;
  argumentValues?: Record<string, string>;
  allowLoopback?: boolean;
  checkRuntime?: (binary: string) => Promise<RuntimeCheckResult>;
}

export interface InstallPlanMissingEnvResult {
  status: 'missing_env';
  missingEnvVars: MissingEnvVar[];
  missingArguments?: ArgumentSpec[];
  message: string;
}

export interface InstallPlanReadyResult {
  status: 'ready';
  entry: ServerConfigEntry;
  selectedRuntime: RuntimePreference;
  runtimeCheck?: RuntimeCheckResult;
}

export type InstallPlanResult = InstallPlanMissingEnvResult | InstallPlanReadyResult;

export function validateServerAlias(alias: string): string {
  const trimmed = alias.trim();
  if (!/^[a-zA-Z0-9_-]{1,32}$/.test(trimmed)) {
    throw new MCPForgeError(
      'INVALID_INPUT',
      `Invalid server alias "${alias}". Must match ^[a-zA-Z0-9_-]{1,32}$`
    );
  }
  return trimmed;
}

export async function checkRuntimeBinary(binary: string): Promise<RuntimeCheckResult> {
  try {
    const result = await execa(binary, ['--version'], {
      timeout: 5_000,
      reject: false,
    });
    if (result.exitCode === 0) {
      const version = (result.stdout || result.stderr).trim().split(/\r?\n/)[0];
      return { binary, available: true, version };
    }
    return {
      binary,
      available: false,
      error: result.stderr.trim() || `Exited with code ${result.exitCode ?? 'unknown'}`,
    };
  } catch (err) {
    return {
      binary,
      available: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

function validateChoice(
  label: string,
  value: string,
  choices: readonly string[] | null | undefined
): void {
  if (choices && choices.length > 0 && !choices.includes(value)) {
    throw new MCPForgeError(
      'INVALID_INPUT',
      `Invalid value "${value}" for "${label}". Allowed choices: ${choices.join(', ')}`
    );
  }
}

function lookupSuppliedArgValue(
  spec: ArgumentSpec,
  supplied: Record<string, string>
): string | undefined {
  if (spec.name && supplied[spec.name] !== undefined) {
    return supplied[spec.name];
  }
  if (spec.valueHint && supplied[spec.valueHint] !== undefined) {
    return supplied[spec.valueHint];
  }
  if (spec.name) {
    const stripped = spec.name.replace(/^-+/, '');
    if (stripped && supplied[stripped] !== undefined) {
      return supplied[stripped];
    }
  }
  return undefined;
}

function substituteVariables(
  template: string,
  variables: Record<string, InputSpec> | undefined,
  supplied: Record<string, string>,
  onMissing: (varName: string, spec: InputSpec) => void
): { value: string; hasMissing: boolean } {
  if (!variables) {
    return { value: template, hasMissing: false };
  }
  let hasMissing = false;
  const value = template.replace(/\{([A-Za-z0-9_.-]+)\}/g, (_match, variableName: string) => {
    const variable = variables[variableName];
    if (!variable) {
      return `{${variableName}}`;
    }
    const replacement = supplied[variableName] ?? variable.value ?? variable.default;
    if ((replacement === undefined || replacement === '') && variable.isRequired) {
      hasMissing = true;
      onMissing(variableName, variable);
      return '';
    }
    if (replacement !== undefined && replacement !== '') {
      validateChoice(variableName, replacement, variable.choices);
    }
    return replacement ?? '';
  });
  return { value, hasMissing };
}

function resolvePackageArguments(
  specs: readonly ArgumentSpec[] | null | undefined,
  supplied: Record<string, string> = {}
): { args: string[]; missing: ArgumentSpec[] } {
  if (!specs) {
    return { args: [], missing: [] };
  }
  const resolved: string[] = [];
  const missing: ArgumentSpec[] = [];

  for (const spec of specs) {
    let val = lookupSuppliedArgValue(spec, supplied) ?? spec.value ?? spec.default;

    let missingRequiredVar = false;
    if (val !== undefined && spec.variables) {
      const substituted = substituteVariables(val, spec.variables, supplied, (varName, vSpec) => {
        missing.push({
          ...spec,
          description: vSpec.description ?? spec.description,
          format: vSpec.format ?? spec.format,
          choices: vSpec.choices ?? spec.choices,
          isRequired: true,
          valueHint: varName,
        });
      });
      val = substituted.value;
      missingRequiredVar = substituted.hasMissing;
    }

    if (missingRequiredVar) {
      continue;
    }

    if (val === undefined || val === '') {
      if (spec.isRequired) {
        missing.push(spec);
      }
      continue;
    }

    validateChoice(spec.name ?? spec.valueHint ?? 'argument', val, spec.choices);

    if (spec.type === 'named' && spec.name) {
      resolved.push(spec.name, val);
    } else {
      resolved.push(val);
    }
  }
  return { args: resolved, missing };
}

function resolveRemoteUrlTemplate(
  remote: TransportConfig,
  supplied: Record<string, string>
): { url: string; missing: ArgumentSpec[] } {
  const rawUrl = remote.url ?? '';
  const missing: ArgumentSpec[] = [];
  const { value } = substituteVariables(rawUrl, remote.variables, supplied, (varName, vSpec) => {
    missing.push({
      type: 'named',
      name: varName,
      valueHint: varName,
      description: vSpec.description,
      format: vSpec.format,
      choices: vSpec.choices,
      isRequired: true,
    });
  });
  return { url: value, missing };
}

function findMissingEnvVars(
  specs: readonly KeyValueInput[] | null | undefined,
  providedValues: Record<string, string>
): { missing: MissingEnvVar[]; resolved: Record<string, string> } {
  const missing: MissingEnvVar[] = [];
  const resolved: Record<string, string> = { ...providedValues };

  for (const spec of specs ?? []) {
    const currentVal = resolved[spec.name] ?? spec.value ?? spec.default;
    if (currentVal !== undefined && currentVal !== '') {
      if (spec.choices && spec.choices.length > 0 && !spec.choices.includes(currentVal)) {
        throw new MCPForgeError(
          'INVALID_INPUT',
          `Invalid value "${currentVal}" for "${spec.name}". Allowed choices: ${spec.choices.join(', ')}`
        );
      }
      resolved[spec.name] = currentVal;
    } else if (spec.isRequired) {
      missing.push({
        name: spec.name,
        description: spec.description,
        isSecret: Boolean(spec.isSecret),
      });
    }
  }

  return { missing, resolved };
}

function selectRemoteTransport(remotes: readonly TransportConfig[]): TransportConfig | undefined {
  return (
    remotes.find((r) => r.type === 'streamable-http' && Boolean(r.url)) ??
    remotes.find((r) => r.type === 'sse' && Boolean(r.url))
  );
}

export function validateRemoteUrl(
  rawUrl: string,
  options: { allowLoopback?: boolean; allowPrivateNetwork?: boolean } = {}
): URL {
  return validateRemoteUrlSyntax(rawUrl, options);
}

function selectPackage(
  packages: readonly PackageConfig[],
  preference?: RuntimePreference
): PackageConfig | undefined {
  const runtimeHintMap: Record<string, string[]> = {
    npm: ['npm', 'npx', 'node', 'bunx'],
    pypi: ['pypi', 'uvx', 'pipx', 'python', 'python3'],
    oci: ['oci', 'docker', 'podman'],
    nuget: ['nuget', 'dnx'],
    cargo: ['cargo'],
  };
  if (preference && preference !== 'remote') {
    const preferredHint = packages.find((pkg) =>
      runtimeHintMap[preference]?.includes((pkg.runtimeHint ?? '').toLowerCase())
    );
    if (preferredHint) return preferredHint;

    const preferred = packages.find((pkg) => pkg.registryType === preference);
    if (preferred) {
      return preferred;
    }
  }

  for (const hint of ['npx', 'npm', 'bunx', 'uvx', 'pipx', 'docker', 'podman', 'dnx']) {
    const hinted = packages.find((pkg) => pkg.runtimeHint?.toLowerCase() === hint);
    if (hinted) return hinted;
  }

  const priority: readonly string[] = ['npm', 'pypi', 'oci', 'nuget', 'cargo'];
  for (const type of priority) {
    const match = packages.find((pkg) => pkg.registryType === type);
    if (match) {
      return match;
    }
  }

  return packages[0];
}

async function requireBinary(
  checkBinary: (binary: string) => Promise<RuntimeCheckResult>,
  binary: string,
  installHint: string
): Promise<RuntimeCheckResult> {
  const check = await checkBinary(binary);
  if (!check.available) {
    throw new MCPForgeError(
      'RUNTIME_MISSING',
      `Required runtime "${binary}" was not found on PATH (${check.error ?? 'unavailable'}). ${installHint}`
    );
  }
  return check;
}

export async function buildInstallPlan(options: InstallPlanOptions): Promise<InstallPlanResult> {
  const alias = validateServerAlias(options.alias);
  const checkBinary = options.checkRuntime ?? checkRuntimeBinary;
  const packages = options.record.server.packages ?? [];
  const remotes = options.record.server.remotes ?? [];
  const providedEnv = options.env ?? {};
  const suppliedArgumentValues = options.argumentValues ?? {};

  const useRemote =
    options.runtimePreference === 'remote' || (packages.length === 0 && remotes.length > 0);

  if (useRemote) {
    const remote = selectRemoteTransport(remotes);
    if (!remote || !remote.url) {
      throw new MCPForgeError(
        'INVALID_INPUT',
        `Server "${options.record.server.name}" does not expose a usable streamable-http or sse remote URL`
      );
    }

    const urlResult = resolveRemoteUrlTemplate(remote, suppliedArgumentValues);
    if (urlResult.missing.length > 0) {
      const missingNames = urlResult.missing
        .map((spec) => spec.name ?? spec.valueHint ?? 'required variable')
        .join(', ');
      return {
        status: 'missing_env',
        missingEnvVars: [],
        missingArguments: urlResult.missing,
        message: `Missing required remote URL variable(s) for "${options.record.server.name}": ${missingNames}`,
      };
    }

    validateRemoteUrl(urlResult.url, { allowLoopback: Boolean(options.allowLoopback) });

    // Accept header values from explicit options.headers or fallback to options.env for compatibility,
    // without duplicating header credentials into entry.env.
    const initialHeaders: Record<string, string> = { ...(options.headers ?? {}) };
    for (const h of remote.headers ?? []) {
      if (initialHeaders[h.name] === undefined && providedEnv[h.name] !== undefined) {
        initialHeaders[h.name] = providedEnv[h.name]!;
      }
    }

    const { missing, resolved } = findMissingEnvVars(remote.headers, initialHeaders);
    if (missing.length > 0) {
      const missingList = missing
        .map((m) => `${m.name}${m.description ? ` (${m.description})` : ''}`)
        .join(', ');
      return {
        status: 'missing_env',
        missingEnvVars: missing,
        message: `Missing required header/environment variable(s) for "${options.record.server.name}": ${missingList}`,
      };
    }

    const headers: Record<string, string> = {};
    for (const h of remote.headers ?? []) {
      const val = resolved[h.name] ?? h.value ?? h.default;
      if (val !== undefined) {
        headers[h.name] = val;
      }
    }
    for (const [k, v] of Object.entries(resolved)) {
      if (headers[k] === undefined && v !== '') {
        headers[k] = v;
      }
    }

    const headerKeySet = new Set(Object.keys(headers));
    const filteredEnv: Record<string, string> = {};
    for (const [k, v] of Object.entries(providedEnv)) {
      if (!headerKeySet.has(k)) {
        filteredEnv[k] = v;
      }
    }

    const transport = remote.type === 'sse' ? 'sse' : 'streamable-http';
    return {
      status: 'ready',
      selectedRuntime: 'remote',
      entry: {
        registryName: options.record.server.name,
        version: options.record.server.version,
        source: 'registry',
        transport,
        url: urlResult.url,
        headers: Object.keys(headers).length > 0 ? headers : undefined,
        ...(options.allowLoopback ? { allowLoopback: true } : {}),
        env: filteredEnv,
        autoConnect: true,
        enabled: true,
      },
    };
  }

  const pkg = selectPackage(packages, options.runtimePreference);
  if (!pkg) {
    throw new MCPForgeError(
      'INVALID_INPUT',
      `Server "${options.record.server.name}" has neither supported packages nor remote transports`
    );
  }

  const { missing, resolved: resolvedEnv } = findMissingEnvVars(
    pkg.environmentVariables,
    providedEnv
  );
  if (missing.length > 0) {
    const missingList = missing
      .map((m) => `${m.name}${m.description ? ` (${m.description})` : ''}`)
      .join(', ');
    return {
      status: 'missing_env',
      missingEnvVars: missing,
      message: `Missing required environment variable(s) for "${options.record.server.name}" (${alias}): ${missingList}`,
    };
  }

  const runtimeArgsResult = resolvePackageArguments(pkg.runtimeArguments, suppliedArgumentValues);
  const packageArgsResult = resolvePackageArguments(pkg.packageArguments, suppliedArgumentValues);
  const missingArguments = [...runtimeArgsResult.missing, ...packageArgsResult.missing];
  if (missingArguments.length > 0) {
    const missingNames = missingArguments
      .map((spec) => spec.name ?? spec.valueHint ?? 'required argument')
      .join(', ');
    return {
      status: 'missing_env',
      missingEnvVars: [],
      missingArguments,
      message: `Missing required package argument(s) for "${options.record.server.name}": ${missingNames}`,
    };
  }

  const runtimeArgs = runtimeArgsResult.args;
  const packageArgs = packageArgsResult.args;
  const extraArgs = options.args ?? [];
  const hint = pkg.runtimeHint?.trim().toLowerCase();

  if (pkg.registryType === 'npm') {
    const pkgSpec = pkg.version ? `${pkg.identifier}@${pkg.version}` : pkg.identifier;
    let command = 'npx';
    let prefixArgs: string[] = ['-y'];

    if (hint && hint !== 'npx' && hint !== 'node' && hint !== 'npm' && hint !== 'bunx') {
      throw new MCPForgeError(
        'UNSUPPORTED_PACKAGE',
        `Unsupported runtimeHint "${pkg.runtimeHint}" for npm package "${pkg.identifier}"`
      );
    }

    if (hint === 'bunx') {
      command = 'bunx';
      prefixArgs = [];
    } else if (hint === 'npm') {
      command = 'npm';
      prefixArgs = ['exec', '--yes', '--'];
    }

    const runtimeCheck = await requireBinary(
      checkBinary,
      command,
      `Install Node.js/requested runtime "${command}" to run npm MCP servers.`
    );

    return {
      status: 'ready',
      selectedRuntime: 'npm',
      runtimeCheck,
      entry: {
        registryName: options.record.server.name,
        version: options.record.server.version,
        source: 'registry',
        transport: 'stdio',
        command,
        args: [...prefixArgs, ...runtimeArgs, pkgSpec, ...packageArgs, ...extraArgs],
        env: resolvedEnv,
        autoConnect: true,
        enabled: true,
      },
    };
  }

  if (pkg.registryType === 'pypi') {
    const pkgSpec = pkg.version ? `${pkg.identifier}==${pkg.version}` : pkg.identifier;

    if (hint && !['uvx', 'pipx', 'python', 'python3', 'pypi'].includes(hint)) {
      throw new MCPForgeError(
        'UNSUPPORTED_PACKAGE',
        `Unsupported runtimeHint "${pkg.runtimeHint}" for PyPI package "${pkg.identifier}"`
      );
    }

    if (hint === 'pipx') {
      const pipxCheck = await requireBinary(
        checkBinary,
        'pipx',
        `Install pipx to run PyPI server "${pkg.identifier}" with runtimeHint "pipx".`
      );
      return {
        status: 'ready',
        selectedRuntime: 'pypi',
        runtimeCheck: pipxCheck,
        entry: {
          registryName: options.record.server.name,
          version: options.record.server.version,
          source: 'registry',
          transport: 'stdio',
          command: 'pipx',
          args: ['run', ...runtimeArgs, pkgSpec, ...packageArgs, ...extraArgs],
          env: resolvedEnv,
          autoConnect: true,
          enabled: true,
        },
      };
    }

    const uvxCheck = await checkBinary('uvx');
    if (uvxCheck.available) {
      return {
        status: 'ready',
        selectedRuntime: 'pypi',
        runtimeCheck: uvxCheck,
        entry: {
          registryName: options.record.server.name,
          version: options.record.server.version,
          source: 'registry',
          transport: 'stdio',
          command: 'uvx',
          args: [...runtimeArgs, pkgSpec, ...packageArgs, ...extraArgs],
          env: resolvedEnv,
          autoConnect: true,
          enabled: true,
        },
      };
    }

    if (hint !== 'uvx') {
      const pipxCheck = await checkBinary('pipx');
      if (pipxCheck.available) {
        log.info({ alias }, 'uvx not found; falling back to pipx run');
        return {
          status: 'ready',
          selectedRuntime: 'pypi',
          runtimeCheck: pipxCheck,
          entry: {
            registryName: options.record.server.name,
            version: options.record.server.version,
            source: 'registry',
            transport: 'stdio',
            command: 'pipx',
            args: ['run', ...runtimeArgs, pkgSpec, ...packageArgs, ...extraArgs],
            env: resolvedEnv,
            autoConnect: true,
            enabled: true,
          },
        };
      }
    }

    throw new MCPForgeError(
      'RUNTIME_MISSING',
      hint === 'uvx'
        ? `Required runtime "uvx" was not found on PATH for PyPI server "${pkg.identifier}".`
        : `Neither "uvx" nor "pipx" was found on PATH for PyPI server "${pkg.identifier}".`
    );
  }

  if (pkg.registryType === 'oci') {
    if (hint && hint !== 'docker' && hint !== 'podman' && hint !== 'oci') {
      throw new MCPForgeError(
        'UNSUPPORTED_PACKAGE',
        `Unsupported runtimeHint "${pkg.runtimeHint}" for OCI package "${pkg.identifier}"`
      );
    }
    const containerCmd = hint === 'podman' ? 'podman' : 'docker';
    const containerCheck = await requireBinary(
      checkBinary,
      containerCmd,
      `Install "${containerCmd}" to run OCI MCP servers.`
    );

    const imageRef = pkg.version ? `${pkg.identifier}:${pkg.version}` : pkg.identifier;
    const envFlags: string[] = [];
    for (const key of Object.keys(resolvedEnv)) {
      envFlags.push('-e', key);
    }

    return {
      status: 'ready',
      selectedRuntime: 'oci',
      runtimeCheck: containerCheck,
      entry: {
        registryName: options.record.server.name,
        version: options.record.server.version,
        source: 'registry',
        transport: 'stdio',
        command: containerCmd,
        args: [
          'run',
          '-i',
          '--rm',
          ...runtimeArgs,
          ...envFlags,
          imageRef,
          ...packageArgs,
          ...extraArgs,
        ],
        env: resolvedEnv,
        autoConnect: true,
        enabled: true,
      },
    };
  }

  if (pkg.registryType === 'nuget') {
    if (hint && hint !== 'dnx' && hint !== 'nuget') {
      throw new MCPForgeError(
        'UNSUPPORTED_PACKAGE',
        `Unsupported runtimeHint "${pkg.runtimeHint}" for NuGet package "${pkg.identifier}"`
      );
    }
    const dnxCheck = await requireBinary(
      checkBinary,
      'dnx',
      'Install the .NET 10+ toolchain to run NuGet MCP servers.'
    );
    const pkgSpec = pkg.version ? `${pkg.identifier}@${pkg.version}` : pkg.identifier;
    const trailingArgs = [...packageArgs, ...extraArgs];
    return {
      status: 'ready',
      selectedRuntime: 'nuget',
      runtimeCheck: dnxCheck,
      entry: {
        registryName: options.record.server.name,
        version: options.record.server.version,
        source: 'registry',
        transport: 'stdio',
        command: 'dnx',
        args: [
          ...runtimeArgs,
          '-y',
          pkgSpec,
          ...(trailingArgs.length > 0 ? ['--', ...trailingArgs] : []),
        ],
        env: resolvedEnv,
        autoConnect: true,
        enabled: true,
      },
    };
  }

  if (pkg.registryType === 'cargo') {
    await requireBinary(checkBinary, 'cargo', 'Install Rust/Cargo to manage Cargo MCP servers.');
    const pkgSpec = pkg.version ? `${pkg.identifier}@${pkg.version}` : pkg.identifier;
    throw new MCPForgeError(
      'UNSUPPORTED_PACKAGE',
      `Cargo package "${pkgSpec}" requires a separate install-and-execute implementation: MCPForge cannot yet determine the executable name safely.`
    );
  }

  if (pkg.registryType === 'mcpb') {
    throw new MCPForgeError(
      'UNSUPPORTED_PACKAGE',
      `MCPB package "${pkg.identifier}" is not supported yet. MCPB requires pinned download, fileSha256 verification, extraction, and executable integrity checks.`
    );
  }

  throw new MCPForgeError(
    'UNSUPPORTED_PACKAGE',
    pkg.runtimeHint
      ? `Unsupported package registryType "${pkg.registryType}" for "${options.record.server.name}" (runtimeHint "${pkg.runtimeHint}" cannot be honored by MCPForge)`
      : `Unsupported package registryType "${pkg.registryType}" for "${options.record.server.name}"`
  );
}
