import { describe, test, expect } from 'vitest';
import { createServer as createHttpServer } from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import type { ViteDevServer } from 'vite';

describe('ViteServer dev middleware fs.deny enforcement', () => {
  test('blocks .modelence.env, .modelence files, .env, and src/server/** via /@fs/ while allowing src/client files', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'modelence-vite-fs-deny-'));
    const originalCwd = process.cwd();
    const originalNodeEnv = process.env.NODE_ENV;
    let closeVite: (() => Promise<void>) | undefined;
    let closeHttp: (() => Promise<void>) | undefined;

    try {
      await fs.mkdir(path.join(tmpDir, '.modelence'), { recursive: true });
      await fs.mkdir(path.join(tmpDir, 'src', 'server'), { recursive: true });
      await fs.mkdir(path.join(tmpDir, 'src', 'client'), { recursive: true });

      await fs.writeFile(
        path.join(tmpDir, 'package.json'),
        JSON.stringify({ name: 'fs-deny-test', type: 'module' })
      );
      await fs.writeFile(
        path.join(tmpDir, 'vite.config.mjs'),
        `export default {
  optimizeDeps: { noDiscovery: true, include: [] },
  server: {
    watch: { usePolling: true, interval: 60000, ignored: ['**/*'] },
    fs: { deny: ['**/user-extra/**'] },
  },
};
`
      );
      await fs.writeFile(path.join(tmpDir, '.env'), 'SECRET=env-value\n');
      await fs.writeFile(
        path.join(tmpDir, '.modelence.env'),
        'MODELENCE_SERVICE_TOKEN="secret-service-token"\n'
      );
      await fs.writeFile(
        path.join(tmpDir, '.modelence.backup.env'),
        'MODELENCE_SERVICE_TOKEN="backup-service-token"\n'
      );
      await fs.writeFile(path.join(tmpDir, '.modelence', 'auth.json'), '{"token":"cli-secret"}\n');
      await fs.writeFile(
        path.join(tmpDir, 'src', 'server', 'app.ts'),
        'export const serverSecret = "top-secret";\n'
      );
      await fs.writeFile(
        path.join(tmpDir, 'src', 'client', 'index.html'),
        '<!doctype html><html><body><div id="root"></div></body></html>\n'
      );
      await fs.writeFile(
        path.join(tmpDir, 'src', 'client', 'App.tsx'),
        'export const App = () => "hello";\n'
      );

      const { transformWithEsbuild } = await import('vite');
      // Warm esbuild while cwd is the repo so Windows doesn't pin tmpDir as esbuild's process cwd.
      await transformWithEsbuild('export const warmup = 1;', 'warmup.ts');

      process.chdir(tmpDir);
      const resolvedRoot = process.cwd();
      process.env.NODE_ENV = 'development';

      const { viteServer } = await import('./viteServer');
      const app = express();
      const httpServer = createHttpServer(app);
      await viteServer.init({ httpServer });

      const internalVite = (viteServer as unknown as { viteServer?: ViteDevServer }).viteServer;
      closeVite = () => internalVite?.close() ?? Promise.resolve();

      app.use(viteServer.middlewares());

      await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
      closeHttp = () =>
        new Promise<void>((resolve) => {
          httpServer.closeAllConnections?.();
          httpServer.close(() => resolve());
        });

      const addr = httpServer.address();
      if (!addr || typeof addr === 'string') {
        throw new Error('Failed to bind test HTTP server');
      }

      const baseUrl = `http://127.0.0.1:${addr.port}`;
      const fsPrefix = `/@fs/${resolvedRoot.replace(/\\/g, '/').replace(/^\/+/, '')}`;

      const blockedPaths = [
        `${fsPrefix}/.modelence.env`,
        `${fsPrefix}/.modelence.backup.env`,
        `${fsPrefix}/.modelence/auth.json`,
        `${fsPrefix}/.env`,
        `${fsPrefix}/src/server/app.ts`,
        `${fsPrefix}/src/server/app.ts?raw`,
      ];

      for (const reqPath of blockedPaths) {
        const res = await fetch(`${baseUrl}${reqPath}`);
        const body = await res.text();
        expect(res.status, `Expected 403 for ${reqPath}`).toBe(403);
        expect(body).not.toContain('secret-service-token');
        expect(body).not.toContain('backup-service-token');
        expect(body).not.toContain('cli-secret');
        expect(body).not.toContain('top-secret');
      }

      const allowedRes = await fetch(`${baseUrl}${fsPrefix}/src/client/App.tsx`);
      const allowedBody = await allowedRes.text();
      expect(allowedRes.status).toBe(200);
      expect(allowedBody).toContain('hello');
    } finally {
      process.chdir(originalCwd);
      if (originalNodeEnv === undefined) {
        delete process.env.NODE_ENV;
      } else {
        process.env.NODE_ENV = originalNodeEnv;
      }
      await closeHttp?.();
      await closeVite?.();
      await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }, 20000);
});
