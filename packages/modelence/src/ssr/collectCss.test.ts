import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'vite';
import { describe, test, expect } from 'vitest';
import {
  collectDevCssAssets,
  renderStylesheetLinks,
  buildEarlyHintsLink,
  type CssAssets,
} from './collectCss';

describe('renderStylesheetLinks', () => {
  test('emits a <link rel="stylesheet"> tag for every asset', () => {
    const assets: CssAssets = {
      hrefs: ['/src/index.css', '/assets/theme-abc.css'],
      source: 'dev',
    };
    const html = renderStylesheetLinks(assets);
    expect(html).toContain('<link rel="stylesheet" href="/src/index.css">');
    expect(html).toContain('<link rel="stylesheet" href="/assets/theme-abc.css">');
  });

  test('returns empty string for no assets', () => {
    expect(renderStylesheetLinks({ hrefs: [], source: 'dev' })).toBe('');
  });

  test('HTML-escapes & and " in hrefs to prevent attribute injection', () => {
    const assets: CssAssets = {
      hrefs: ['/x.css?a=1&b=2', '/oops".css'],
      source: 'dev',
    };
    const html = renderStylesheetLinks(assets);
    expect(html).toContain('href="/x.css?a=1&amp;b=2"');
    expect(html).toContain('href="/oops&quot;.css"');
    // Critically — no raw quote that would close the attribute.
    expect(html).not.toContain('oops".css');
  });
});

describe('buildEarlyHintsLink', () => {
  test('formats each asset as an RFC 8288 Link value', () => {
    const links = buildEarlyHintsLink({
      hrefs: ['/a.css', '/b.css'],
      source: 'prod',
    });
    expect(links).toEqual(['</a.css>; rel=preload; as=style', '</b.css>; rel=preload; as=style']);
  });

  test('returns empty array for no assets', () => {
    expect(buildEarlyHintsLink({ hrefs: [], source: 'dev' })).toEqual([]);
  });
});

describe('collectDevCssAssets', () => {
  test('keeps imported styles separate from CSS requested as a string or URL', async () => {
    // macOS's temp dir is a symlink, while Vite keys modules by their real path.
    const root = await realpath(await mkdtemp(join(tmpdir(), 'modelence-ssr-css-')));
    const server = await createServer({
      root,
      configFile: false,
      server: { middlewareMode: true, hmr: false, watch: null },
      optimizeDeps: { noDiscovery: true },
    });

    try {
      await writeFile(
        join(root, 'index.tsx'),
        `import './page.css';
         import './nested';
         import './separate.css?raw';
         import './separate.css';
         import './embedded.css?v=1&inline';
         export { default as text } from './shadow.css?inline';
         export { default as raw } from './print.css?raw';
         export { default as url } from './alternate.css?url';`
      );
      await writeFile(join(root, 'nested.js'), "import './page.css'; import './theme.css?v=1';");
      for (const name of [
        'page',
        'theme',
        'shadow',
        'print',
        'alternate',
        'separate',
        'embedded',
      ]) {
        await writeFile(join(root, name + '.css'), 'body { color: red }');
      }

      const entry = await server.ssrLoadModule('/index.tsx');
      expect(entry.text).toContain('color: red');
      expect(entry.raw).toContain('color: red');
      expect(entry.url).toContain('alternate.css');
      const assets = collectDevCssAssets(server, '/index.tsx');
      expect(assets.hrefs.sort()).toEqual(['/page.css', '/separate.css', '/theme.css?v=1']);
    } finally {
      await server.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});
