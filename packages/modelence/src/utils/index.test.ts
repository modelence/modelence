import { isServer, requireServer, htmlToText } from './index';

type MutableGlobal = typeof globalThis & { window?: unknown };

function setGlobalWindow(value?: unknown) {
  const target = globalThis as MutableGlobal;
  if (value === undefined) {
    target.window = undefined as unknown as Window & typeof globalThis;
    return;
  }
  target.window = value as unknown as Window & typeof globalThis;
}

describe('utils/index', () => {
  describe('isServer', () => {
    test('should return true when window is not an object', () => {
      const result = isServer();
      expect(result).toBe(true);
    });

    test('should return false when window is an object', () => {
      const target = globalThis as MutableGlobal;
      const originalWindow = target.window;
      setGlobalWindow({});

      const result = isServer();
      expect(result).toBe(false);

      // Cleanup
      if (originalWindow === undefined) {
        setGlobalWindow(undefined);
      } else {
        setGlobalWindow(originalWindow);
      }
    });
  });

  describe('requireServer', () => {
    test('should not throw error when running on server', () => {
      expect(() => requireServer()).not.toThrow();
    });

    test('should throw error when running on client', () => {
      const target = globalThis as MutableGlobal;
      const originalWindow = target.window;
      setGlobalWindow({});

      expect(() => requireServer()).toThrow('This function can only be called on the server');

      // Cleanup
      if (originalWindow === undefined) {
        setGlobalWindow(undefined);
      } else {
        setGlobalWindow(originalWindow);
      }
    });
  });

  describe('htmlToText', () => {
    test('should remove HTML tags', () => {
      expect(htmlToText('<p>Hello World</p>')).toBe('Hello World');
      expect(htmlToText('<div><span>Test</span></div>')).toBe('Test');
      expect(htmlToText('<a href="#">Link</a>')).toBe('Link');
    });

    test('should collapse multiple spaces', () => {
      expect(htmlToText('Hello    World')).toBe('Hello World');
      expect(htmlToText('Test\n\nMultiple\n\nLines')).toBe('Test Multiple Lines');
      expect(htmlToText('  Spaces   everywhere  ')).toBe('Spaces everywhere');
    });

    test('should trim whitespace', () => {
      expect(htmlToText('  Hello World  ')).toBe('Hello World');
      expect(htmlToText('\n\nTest\n\n')).toBe('Test');
    });

    test('should handle complex HTML', () => {
      const html = `
        <div>
          <h1>Title</h1>
          <p>First paragraph with <strong>bold</strong> text.</p>
          <ul>
            <li>Item 1</li>
            <li>Item 2</li>
          </ul>
        </div>
      `;
      const result = htmlToText(html);
      expect(result).toBe('Title First paragraph with bold text. Item 1 Item 2');
    });

    test('should handle empty string', () => {
      expect(htmlToText('')).toBe('');
    });

    test('should handle plain text without HTML', () => {
      expect(htmlToText('Just plain text')).toBe('Just plain text');
    });

    test('should keep the URL of an absolute link', () => {
      const html = `
        <p>Click the button below to sign in:</p>
        <a href="https://app.example.com/api/_internal/auth/magic-link?token=abc"
           style="background-color: #5509D9; color: white;">
          Sign In
        </a>
      `;
      expect(htmlToText(html)).toBe(
        'Click the button below to sign in: Sign In (https://app.example.com/api/_internal/auth/magic-link?token=abc)'
      );
      expect(htmlToText("<a class='btn' href='https://example.com/reset'>Reset Password</a>")).toBe(
        'Reset Password (https://example.com/reset)'
      );
    });

    test('should not repeat a URL that is already the link text', () => {
      expect(
        htmlToText('<a href="https://example.com/verify">https://example.com/verify</a>')
      ).toBe('https://example.com/verify');
    });

    test('should drop non-absolute link targets', () => {
      expect(htmlToText('<a href="/settings">Settings</a>')).toBe('Settings');
      expect(htmlToText('<a href="mailto:help@example.com">Help</a>')).toBe('Help');
      expect(htmlToText('<a data-href="https://example.com">Link</a>')).toBe('Link');
    });

    test('should not run text into a link when there is no whitespace between blocks', () => {
      const url = 'https://app.example.com/api/_internal/auth/magic-link?token=abc';
      expect(
        htmlToText(
          `<p>Hi,</p><p><a href="${url}">${url}</a></p><p>Or enter this code:</p><p>123</p>`
        )
      ).toBe(`Hi, ${url} Or enter this code: 123`);
      expect(htmlToText(`<div>${url}</div><h2 class="next">Next</h2>`)).toBe(`${url} Next`);
      expect(htmlToText(`${url}<br />Next`)).toBe(`${url} Next`);
    });

    test('should keep words split by inline tags together', () => {
      expect(htmlToText('<strong>S</strong>ign <em>in</em>.')).toBe('Sign in.');
    });

    test('should drop comments, styles and other hidden content', () => {
      const html =
        '<html><head><title>Sign in</title><style>p > a { color: red; }</style></head>' +
        '<body><!-- a > b --><header>Acme</header><style type="text/css">.x {}</style><p>Hi</p></body></html>';
      expect(htmlToText(html)).toBe('Acme Hi');
    });

    test('should decode HTML entities', () => {
      expect(htmlToText('<p>You didn&#39;t ask? Fish &amp; Chips&nbsp;&copy;&#x20;2026</p>')).toBe(
        "You didn't ask? Fish & Chips © 2026"
      );
      expect(htmlToText('<a href="https://example.com/reset?a=1&amp;b=2">Reset</a>')).toBe(
        'Reset (https://example.com/reset?a=1&b=2)'
      );
      expect(htmlToText('&lt;b&gt; &amp;lt; &unknown; &constructor; &#99999999;')).toBe(
        '<b> &lt; &unknown; &constructor; &#99999999;'
      );
    });

    test('should handle self-closing tags', () => {
      expect(htmlToText('Line 1<br/>Line 2')).toBe('Line 1 Line 2');
      expect(htmlToText('Image: <img src="test.jpg" />')).toBe('Image:');
    });
  });
});
