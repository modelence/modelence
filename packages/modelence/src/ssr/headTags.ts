const HEAD_CLOSE_TAG = '</head>';
const TITLE_OPEN_TAG_REGEX = /<title[\s>]/i;
const TEMPLATE_TITLE_REGEX = /<title\b[^>]*>[\s\S]*?<\/title>\s*/i;

//Inserts `html` just before `</head>` in the template prelude.
export function injectIntoHead(prelude: string, html: string): string {
  if (!html) {
    return prelude;
  }
  const headCloseIndex = prelude.lastIndexOf(HEAD_CLOSE_TAG);
  if (headCloseIndex === -1) {
    return html + prelude;
  }
  return prelude.slice(0, headCloseIndex) + html + prelude.slice(headCloseIndex);
}

// Writes the head tags React hoisted (`<title>`, `<meta>`, `<link>`, ...) into
// the template's `<head>`, as React escaped them. When the app renders a
// `<title>`, the template's is dropped so `<head>` has only one.
export function injectAppHeadTags(prelude: string, preambleHtml: string): string {
  if (!preambleHtml) {
    return prelude;
  }
  const head = TITLE_OPEN_TAG_REGEX.test(preambleHtml)
    ? prelude.replace(TEMPLATE_TITLE_REGEX, '')
    : prelude;
  return injectIntoHead(head, preambleHtml);
}
