import { describe, test, expect } from 'vitest';
import { injectAppHeadTags, injectIntoHead } from './headTags';

const prelude =
  '<!doctype html><html><head><meta charset="UTF-8" />\n' +
  '    <title>My App</title>\n' +
  '    <script type="module" src="/assets/index.js"></script></head><body>';

describe('injectAppHeadTags', () => {
  test('places app head tags before </head>', () => {
    const result = injectAppHeadTags(prelude, '<meta property="og:image" content="x"/>');
    expect(result).toContain('<meta property="og:image" content="x"/></head><body>');
  });

  test("drops the template's <title> when the app renders one", () => {
    const result = injectAppHeadTags(prelude, '<title>Journal</title><meta name="description"/>');
    expect(result).not.toContain('My App');
    expect(result.match(/<title>/g)).toHaveLength(1);
    expect(result).toContain('<title>Journal</title><meta name="description"/></head>');
    expect(result).toContain('<script type="module" src="/assets/index.js"></script>');
  });

  test("keeps the template's <title> when the app renders none", () => {
    const result = injectAppHeadTags(prelude, '<meta name="description" content="d"/>');
    expect(result).toContain('<title>My App</title>');
  });

  test('keeps escaped text as React wrote it', () => {
    const escaped = '<title>&lt;/title&gt;&lt;script&gt;alert(1)&lt;/script&gt;</title>';
    const result = injectAppHeadTags(prelude, escaped);
    expect(result).toContain(escaped);
    expect(result).not.toContain('<script>alert(1)');
  });

  test('returns the prelude unchanged for an empty preamble', () => {
    expect(injectAppHeadTags(prelude, '')).toBe(prelude);
  });
});

describe('injectIntoHead', () => {
  test('prepends when the template has no </head>', () => {
    expect(injectIntoHead('<body>', '<link/>')).toBe('<link/><body>');
  });
});
