import { ErrorCode, McpError, type CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { ZodError } from 'zod';

export type MCPForgeErrorCode =
  | 'INVALID_INPUT'
  | 'NOT_FOUND'
  | 'RUNTIME_MISSING'
  | 'MISSING_ENV_VARS'
  | 'REGISTRY_ERROR'
  | 'CONNECTION_ERROR'
  | 'TIMEOUT'
  | 'SECURITY_VIOLATION'
  | 'BUILD_ERROR'
  | 'UNSUPPORTED_PACKAGE'
  | 'RESOURCE_EXHAUSTED'
  | 'INTERNAL_ERROR';

const CODE_TO_MCP_ERROR: Record<MCPForgeErrorCode, ErrorCode> = {
  INVALID_INPUT: ErrorCode.InvalidParams,
  NOT_FOUND: ErrorCode.InvalidParams,
  RUNTIME_MISSING: ErrorCode.InternalError,
  MISSING_ENV_VARS: ErrorCode.InvalidParams,
  REGISTRY_ERROR: ErrorCode.InternalError,
  CONNECTION_ERROR: ErrorCode.ConnectionClosed,
  TIMEOUT: ErrorCode.RequestTimeout,
  SECURITY_VIOLATION: ErrorCode.InvalidRequest,
  BUILD_ERROR: ErrorCode.InternalError,
  UNSUPPORTED_PACKAGE: ErrorCode.InvalidParams,
  RESOURCE_EXHAUSTED: ErrorCode.InternalError,
  INTERNAL_ERROR: ErrorCode.InternalError,
};

/**
 * Domain error for MCPForge operations with structured error codes and optional context.
 */
export class MCPForgeError extends Error {
  readonly code: MCPForgeErrorCode;
  readonly details?: unknown;

  constructor(code: MCPForgeErrorCode, message: string, details?: unknown) {
    super(message);
    this.name = 'MCPForgeError';
    this.code = code;
    this.details = details;
  }

  toMcpError(): McpError {
    return new McpError(CODE_TO_MCP_ERROR[this.code], this.message, this.details);
  }
}

export function getErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  if (typeof error === 'string') {
    return error;
  }
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

export function formatZodError(error: ZodError): string {
  return error.issues
    .map((issue) => {
      const path = issue.path.length > 0 ? issue.path.join('.') : '(root)';
      return `${path}: ${issue.message}`;
    })
    .join('; ');
}

export function toMcpError(error: unknown): McpError {
  if (error instanceof McpError) {
    return error;
  }
  if (error instanceof MCPForgeError) {
    return error.toMcpError();
  }
  if (error instanceof ZodError) {
    return new McpError(ErrorCode.InvalidParams, `Validation error: ${formatZodError(error)}`);
  }
  return new McpError(ErrorCode.InternalError, getErrorMessage(error));
}

export function formatToolErrorResult(error: unknown, context?: string): CallToolResult {
  let message: string;
  if (error instanceof ZodError) {
    message = `Validation error: ${formatZodError(error)}`;
  } else if (error instanceof MCPForgeError) {
    message = `[${error.code}] ${error.message}`;
  } else {
    message = getErrorMessage(error);
  }

  const text = context ? `${context}: ${message}` : message;
  return {
    isError: true,
    content: [{ type: 'text', text }],
  };
}
