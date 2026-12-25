export function isServer() {
  return typeof window !== 'object';
}

export function requireServer() {
  if (!isServer()) {
    throw new Error('This function can only be called on the server');
  }
}

// Comments and elements whose content is never shown in the email body.
const hiddenContentPattern =
  /<!--[\s\S]*?-->|<(head|title|style|script)(?:\s[^>]*)?>[\s\S]*?<\/\1\s*>/gi;

// Matches an <a> element with a quoted href; groups: quote, href, inner HTML.
const anchorPattern = /<a\s(?:[^>]*?\s)?href\s*=\s*(["'])(.*?)\1[^>]*>([\s\S]*?)<\/a>/gi;

// Elements that start a new line when rendered, so the text around them is separate.
const blockTagPattern =
  /<\/?(?:address|article|aside|blockquote|body|br|center|dd|div|dl|dt|footer|h[1-6]|header|hr|li|main|nav|ol|p|pre|section|table|tbody|td|tfoot|th|thead|tr|ul)(?:[\s/][^>]*)?>/gi;

const namedEntities = new Map([
  ['amp', '&'],
  ['lt', '<'],
  ['gt', '>'],
  ['quot', '"'],
  ['apos', "'"],
  ['nbsp', ' '],
  ['copy', '©'],
  ['reg', '®'],
  ['trade', '™'],
  ['hellip', '…'],
  ['ndash', '–'],
  ['mdash', '—'],
  ['lsquo', '‘'],
  ['rsquo', '’'],
  ['ldquo', '“'],
  ['rdquo', '”'],
  ['bull', '•'],
  ['middot', '·'],
]);

function decodeEntities(text: string) {
  return text.replace(/&(?:#(\d+)|#x([\da-f]+)|([a-z]+));/gi, (entity, decimal, hex, name) => {
    if (name) {
      return namedEntities.get(name) ?? entity;
    }
    const codePoint = decimal ? parseInt(decimal, 10) : parseInt(hex, 16);
    return codePoint <= 0x10ffff ? String.fromCodePoint(codePoint) : entity;
  });
}

export function htmlToText(html: string) {
  const text = html
    .replace(hiddenContentPattern, ' ')
    .replace(anchorPattern, (anchor, _quote, href: string, label: string) => {
      // Keep absolute link targets, or a plain-text email loses the link a button points to.
      if (!/^https?:\/\//i.test(href)) {
        return anchor;
      }
      const labelText = label.replace(/<[^>]*>/g, '').trim();
      return labelText === href ? anchor : `${label} (${href})`;
    })
    // Without a space here, `<p>${url}</p><p>Next` would run the next word into the URL.
    .replace(blockTagPattern, ' ')
    .replace(/<[^>]*>/g, '');

  // Decode last, so escaped text such as `&lt;b&gt;` isn't mistaken for a tag.
  return decodeEntities(text).replace(/\s+/g, ' ').trim();
}
