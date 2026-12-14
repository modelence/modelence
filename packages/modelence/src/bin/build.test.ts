import { createRequire } from 'node:module';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { expect, test } from 'vitest';

test('runs each vite plugin once per client and ssr build', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'modelence-build-'));
  try {
    await mkdir(join(dir, 'src/client'), { recursive: true });
    await writeFile(join(dir, 'index.html'), '<html><head></head><body></body></html>');
    await writeFile(join(dir, 'src/client/index.tsx'), 'export default 1');
    await writeFile(join(dir, 'server.ts'), 'export default 1');
    await writeFile(
      join(dir, 'modelence.config.ts'),
      "export default { serverDir: '.', serverEntry: 'server.ts' }"
    );
    await writeFile(
      join(dir, 'vite.config.mjs'),
      `import { appendFileSync } from 'node:fs';
      export default {
        plugins: [{
          name: 'record-build',
          configResolved(config) {
            appendFileSync('targets.txt', config.build.ssr ? 'ssr\\n' : 'client\\n');
          },
        }],
      };`
    );

    await promisify(execFile)(
      process.execPath,
      [createRequire(import.meta.url).resolve('tsx/cli'), join(__dirname, 'modelence.ts'), 'build'],
      { cwd: dir }
    );
    expect(await readFile(join(dir, 'targets.txt'), 'utf8')).toBe('client\nssr\n');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 15000);
