import { createRequire } from 'node:module';
import path from 'node:path';
import { execa } from 'execa';
import { z } from 'zod';
import { MCPForgeError } from './errors.js';
import { createComponentLogger } from './logger.js';

const log = createComponentLogger('inspector');
const require = createRequire(import.meta.url);

export const DEFAULT_INSPECTOR_TIMEOUT_MS = 10_000;

const InspectorCliOutputSchema = z
  .object({
    result: z
      .object({
        tools: z
          .array(
            z
              .object({
                name: z.string(),
              })
              .passthrough()
          )
          .optional(),
      })
      .passthrough()
      .optional(),
    schemaFindings: z
      .array(
        z
          .object({
            toolName: z.string(),
            findings: z.array(
              z
                .object({
                  severity: z.string(),
                })
                .passthrough()
            ),
          })
          .passthrough()
      )
      .optional(),
  })
  .passthrough();

export interface InspectorVerificationResult {
  tools: string[];
  schemaWarnings: number;
  schemaErrors: number;
  durationMs: number;
  stderr: string;
}

export function resolveInspectorLauncherPath(): string | undefined {
  try {
    const pkgJsonPath = require.resolve('@modelcontextprotocol/inspector/package.json');
    return path.join(path.dirname(pkgJsonPath), 'clients', 'launcher', 'build', 'index.js');
  } catch {
    return undefined;
  }
}

export async function inspectServerWithInspectorCli(
  command: string,
  args: readonly string[],
  options: {
    method?: string;
    strict?: boolean;
    timeoutMs?: number;
    cwd?: string;
    env?: NodeJS.ProcessEnv;
  } = {}
): Promise<InspectorVerificationResult> {
  const launcherPath = resolveInspectorLauncherPath();
  if (!launcherPath) {
    throw new MCPForgeError(
      'RUNTIME_MISSING',
      '@modelcontextprotocol/inspector is not installed. Run "pnpm add -D @modelcontextprotocol/inspector" to use Inspector CLI verification.'
    );
  }

  const method = options.method ?? 'tools/list';
  const strict = options.strict ?? true;
  const timeoutMs = options.timeoutMs ?? DEFAULT_INSPECTOR_TIMEOUT_MS;
  const startedAt = Date.now();

  const inspectorArgs = ['--cli', '--method', method, '--format', 'json', '--quiet'];
  if (strict && method === 'tools/list') {
    inspectorArgs.push('--strict');
  }
  inspectorArgs.push('--', command, ...args);

  const execResult = await execa(process.execPath, [launcherPath, ...inspectorArgs], {
    cwd: options.cwd,
    env: options.env ? { ...process.env, ...options.env } : process.env,
    timeout: timeoutMs,
    reject: false,
  });

  if (execResult.stderr.trim().length > 0) {
    log.debug(
      { command, args, inspectorStderr: execResult.stderr.trim() },
      'MCP Inspector CLI diagnostic output'
    );
  }

  if (execResult.exitCode !== 0) {
    const detail = [execResult.stderr, execResult.stdout].filter(Boolean).join('\n').trim();
    throw new MCPForgeError(
      'BUILD_ERROR',
      `MCP Inspector CLI check failed (exit code ${execResult.exitCode ?? 'unknown'}): ${detail.slice(0, 1500)}`
    );
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(execResult.stdout) as unknown;
  } catch (err) {
    throw new MCPForgeError(
      'BUILD_ERROR',
      `MCP Inspector CLI returned non-JSON output: ${err instanceof Error ? err.message : String(err)}`
    );
  }

  const validated = InspectorCliOutputSchema.safeParse(parsedJson);
  if (!validated.success) {
    throw new MCPForgeError(
      'BUILD_ERROR',
      `Unexpected MCP Inspector CLI JSON shape: ${validated.error.message}`
    );
  }

  const tools = (validated.data.result?.tools ?? []).map((t) => t.name);
  let schemaWarnings = 0;
  let schemaErrors = 0;
  for (const entry of validated.data.schemaFindings ?? []) {
    for (const finding of entry.findings) {
      if (finding.severity === 'error') {
        schemaErrors += 1;
      } else {
        schemaWarnings += 1;
      }
    }
  }

  return {
    tools,
    schemaWarnings,
    schemaErrors,
    durationMs: Date.now() - startedAt,
    stderr: execResult.stderr.trim(),
  };
}
