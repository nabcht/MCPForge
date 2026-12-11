import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

export async function writePrivateFileAtomically(filePath: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${randomUUID()}`;
  try {
    await fs.writeFile(tmpPath, content, {
      encoding: 'utf8',
      flag: 'wx',
      mode: 0o600,
    });
    if (process.platform !== 'win32') {
      await fs.chmod(tmpPath, 0o600);
    }
    await fs.rename(tmpPath, filePath);
  } catch (err) {
    await fs.rm(tmpPath, { force: true }).catch(() => undefined);
    throw err;
  }
}
