#!/usr/bin/env node
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);

function resolveInspectorLauncher() {
  const pkgJsonPath = require.resolve('@modelcontextprotocol/inspector/package.json');
  return path.join(path.dirname(pkgJsonPath), 'clients', 'launcher', 'build', 'index.js');
}

function parseArgs(argv) {
  let method = 'tools/list';
  let strict = true;
  let format = 'json';
  let quiet = false;
  let serverUrl;
  let isolated = false;
  const targetArgs = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--') {
      targetArgs.push(...argv.slice(i + 1));
      break;
    }
    if (arg === '--method' && argv[i + 1]) {
      method = argv[i + 1];
      i += 1;
    } else if (arg?.startsWith('--method=')) {
      method = arg.slice('--method='.length);
    } else if (arg === '--format' && argv[i + 1]) {
      format = argv[i + 1];
      i += 1;
    } else if (arg?.startsWith('--format=')) {
      format = arg.slice('--format='.length);
    } else if (arg === '--server-url' && argv[i + 1]) {
      serverUrl = argv[i + 1];
      i += 1;
    } else if (arg?.startsWith('--server-url=')) {
      serverUrl = arg.slice('--server-url='.length);
    } else if (arg === '--no-strict') {
      strict = false;
    } else if (arg === '--strict') {
      strict = true;
    } else if (arg === '--quiet' || arg === '-q') {
      quiet = true;
    } else if (arg === '--isolated') {
      isolated = true;
    } else if (arg === '--help' || arg === '-h') {
      process.stderr.write(
        [
          'Usage: pnpm inspect:cli [options] [-- <targetCommand...>]',
          '',
          'Options:',
          '  --method <name>       MCP method to invoke (default: tools/list)',
          '  --format <json|text>  Output format (default: json)',
          '  --no-strict           Disable --strict schema portability check',
          '  --quiet, -q           Suppress non-result banners',
          '  --isolated            Run the target with a temporary home directory',
          '  --server-url <url>    Inspect a remote HTTP/SSE server URL instead of stdio',
          '',
          'Defaults to inspecting "node dist/index.js" when no target command is given.',
          '',
        ].join('\n')
      );
      process.exit(0);
    } else {
      targetArgs.push(...argv.slice(i));
      break;
    }
  }

  return { method, strict, format, quiet, serverUrl, isolated, targetArgs };
}

const opts = parseArgs(process.argv.slice(2));
const launcher = resolveInspectorLauncher();
const isolatedHome = opts.isolated
  ? fs.mkdtempSync(path.join(os.tmpdir(), 'mcpforge-inspector-home-'))
  : undefined;

const inspectorArgs = ['--cli', '--method', opts.method, '--format', opts.format];
if (opts.strict && opts.method === 'tools/list') {
  inspectorArgs.push('--strict');
}
if (opts.quiet) {
  inspectorArgs.push('--quiet');
}

if (opts.serverUrl) {
  inspectorArgs.push('--server-url', opts.serverUrl);
} else {
  const target = opts.targetArgs.length > 0 ? opts.targetArgs : [process.execPath, 'dist/index.js'];
  if (opts.targetArgs.length === 0 && !fs.existsSync(path.resolve('dist', 'index.js'))) {
    process.stderr.write('Error: dist/index.js not found. Run "pnpm build" first.\n');
    process.exit(1);
  }
  inspectorArgs.push('--', ...target);
}

const child = spawn(process.execPath, [launcher, ...inspectorArgs], {
  env: isolatedHome
    ? {
        ...process.env,
        HOME: isolatedHome,
        USERPROFILE: isolatedHome,
      }
    : process.env,
  stdio: 'inherit',
});

child.on('exit', (code, signal) => {
  if (isolatedHome) {
    fs.rmSync(isolatedHome, { recursive: true, force: true });
  }
  if (signal) {
    process.stderr.write(`Inspector exited via signal ${signal}\n`);
    process.exit(1);
  }
  process.exit(code ?? 1);
});

child.on('error', (err) => {
  if (isolatedHome) {
    fs.rmSync(isolatedHome, { recursive: true, force: true });
  }
  process.stderr.write(`Failed to launch @modelcontextprotocol/inspector: ${err.message}\n`);
  process.exit(1);
});
