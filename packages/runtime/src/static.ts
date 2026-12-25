import { createReadStream, realpathSync, statSync } from 'node:fs';
import type { ServerResponse } from 'node:http';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { log } from './log';

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.wasm': 'application/wasm',
  '.mp3': 'audio/mpeg',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.pdf': 'application/pdf',
};

// Bundlers emit content-hashed files under assets/ or static/, named
// `index-BkX_2-aQ.js` (8 base64url or base32 characters) or
// `main.3f2a1b9c.js` (8 or more hex digits).
const HASHED_ASSET =
  /[\\/](?:assets|static)[\\/][^\\/]*[.-]([0-9a-f]{8,}|[0-9a-zA-Z_-]{8})(?:\.[0-9a-zA-Z]+)+$/;

/*
  Whether a file can be cached forever because its name changes with its
  content. Everything else (index.html above all) must revalidate so deploys
  show up. Files copied as they are also land in assets/ and static/, so words,
  dates and sizes (`hero-background.png`, `banner-1200x630.jpg`) must not pass
  for a hash: browsers would keep the old file for a year. When in doubt this
  says no, which only costs a repeated download.
*/
function isImmutableAsset(filePath: string): boolean {
  const hash = HASHED_ASSET.exec(filePath)?.[1];
  if (!hash || extname(filePath).toLowerCase() === '.html') {
    return false;
  }
  if (/^[0-9a-f]+$/.test(hash)) {
    return /[0-9]/.test(hash) && /[a-f]/.test(hash);
  }
  const isCapitalizedWord = /^[A-Z][a-z]+$/.test(hash);
  return /[A-Z]/.test(hash) && !isCapitalizedWord;
}

/*
  Maps a request path to a file inside the site root, or null when it is not
  a regular file. Traversal (including via symlinks) is blocked by checking
  lexical containment first and canonicalized realpath containment second.
*/
function isWithinRoot(root: string, candidate: string): boolean {
  if (candidate === root) {
    return true;
  }
  const prefix = root.endsWith(sep) ? root : root + sep;
  return candidate.startsWith(prefix);
}

export function resolveStaticFile(root: string, urlPath: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(urlPath.split('?')[0]);
  } catch {
    return null;
  }
  const target = resolve(root, '.' + normalize('/' + decoded));
  if (!isWithinRoot(root, target)) {
    return null;
  }
  try {
    const realRoot = realpathSync(root);
    const realTarget = realpathSync(target);
    if (!isWithinRoot(realRoot, realTarget)) {
      return null;
    }
    const stat = statSync(realTarget);
    if (stat.isFile()) {
      return realTarget;
    }
    if (stat.isDirectory()) {
      const index = join(realTarget, 'index.html');
      const realIndex = realpathSync(index);
      if (!isWithinRoot(realRoot, realIndex)) {
        return null;
      }
      return statSync(realIndex).isFile() ? realIndex : null;
    }
  } catch {
    // Missing or broken symlink — the caller decides between SPA fallback, proxy and 404.
  }
  return null;
}

export function sendFile(response: ServerResponse, filePath: string, status = 200): void {
  if (response.destroyed || response.writableEnded) {
    return;
  }
  const type = MIME_TYPES[extname(filePath).toLowerCase()] || 'application/octet-stream';
  const immutable = isImmutableAsset(filePath);
  const stream = createReadStream(filePath);

  const onResponseClose = () => {
    if (!response.writableFinished) {
      stream.destroy();
    }
  };
  const detachCloseListener = () => {
    response.off('close', onResponseClose);
  };
  response.on('close', onResponseClose);
  stream.once('close', detachCloseListener);

  // Headers go out once the file is open, so an unreadable file (deleted
  // between stat and read, a permission problem) is a 500 for this request
  // rather than a crash of the whole router.
  stream.once('open', () => {
    if (response.destroyed || response.writableEnded) {
      stream.destroy();
      return;
    }
    response.writeHead(status, {
      'Content-Type': type,
      'Cache-Control': immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
    });
    stream.pipe(response);
  });
  stream.once('error', (error) => {
    detachCloseListener();
    log('Could not read ' + filePath + ': ' + error.message);
    if (response.destroyed || response.writableEnded) {
      return;
    }
    if (response.headersSent) {
      response.destroy();
      return;
    }
    response.writeHead(500, { 'Content-Type': 'text/plain' }).end('Internal server error');
  });
}
