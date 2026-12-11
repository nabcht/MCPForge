#!/usr/bin/env node
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const vitestCli = path.join(projectRoot, 'node_modules', 'vitest', 'vitest.mjs');
const child = spawn(process.execPath, [vitestCli, 'run'], {
  cwd: projectRoot,
  env: {
    ...process.env,
    MCPFORGE_INTEGRATION_TESTS: '1',
  },
  stdio: 'inherit',
});

child.on('error', (err) => {
  process.stderr.write(`Failed to launch Vitest integration suite: ${err.message}\n`);
  process.exitCode = 1;
});

child.on('exit', (code, signal) => {
  if (signal) {
    process.stderr.write(`Vitest integration suite exited via signal ${signal}\n`);
    process.exitCode = 1;
    return;
  }
  process.exitCode = code ?? 1;
});
