const ATTRIBUTES = `(?:"[^"]*"|'[^']*'|[^'">])*`;
// Comments and script bodies are matched whole, so markup inside them is not
// mistaken for the page's own. The lookaheads keep custom elements such as
// <base-button> out.
const TAGS = new RegExp(
  `<!--[\\s\\S]*?-->|<(script)(?=[\\s/>])(${ATTRIBUTES})>[\\s\\S]*?</script\\s*>|<(link|base)(?=[\\s/>])(${ATTRIBUTES})>`,
  'gi'
);

/*
  The scripts and stylesheets a page loads from its own server, as paths.
  `origins` are the addresses of that server; the page is at the root of the
  first one.
*/
export function pageAssets(html: string, origins: string[]): string[] {
  const paths = new Set<string>();
  let base = `${origins[0]}/`;
  let hasBase = false;
  for (const match of html.matchAll(TAGS)) {
    const tag = (match[1] ?? match[3])?.toLowerCase();
    if (!tag) {
      continue;
    }
    const attributes = parseAttributes(match[2] ?? match[4]);
    if (tag === 'base') {
      // Only the first <base> with an href counts.
      if (!hasBase && attributes.href !== undefined) {
        base = resolveUrl(attributes.href, base)?.href ?? base;
        hasBase = true;
      }
      continue;
    }
    const isStylesheet = attributes.rel?.toLowerCase().split(/\s+/).includes('stylesheet');
    // Browsers with module support skip nomodule scripts.
    const isScript = tag === 'script' && attributes.nomodule === undefined;
    const reference = isScript ? attributes.src : isStylesheet ? attributes.href : undefined;
    const url = reference ? resolveUrl(reference, base) : null;
    if (url && origins.includes(url.origin)) {
      paths.add(url.pathname + url.search);
    }
  }
  return [...paths];
}

function parseAttributes(source: string): Record<string, string | undefined> {
  const attributes: Record<string, string | undefined> = {};
  for (const [, name, double, single, bare] of source.matchAll(
    /([^\s"'>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g
  )) {
    attributes[name.toLowerCase()] ??= decodeEntities(double ?? single ?? bare ?? '').trim();
  }
  return attributes;
}

// Template engines escape `&`, and some of them `/` and `=`, in attributes.
function decodeEntities(value: string): string {
  return value.replace(/&(?:amp|#(\d{1,6})|#x([\da-f]{1,5}));/gi, (_, decimal, hex) =>
    decimal || hex ? String.fromCodePoint(decimal ? Number(decimal) : parseInt(hex, 16)) : '&'
  );
}

function resolveUrl(reference: string, base: string): URL | null {
  try {
    return new URL(reference, base);
  } catch {
    return null;
  }
}
