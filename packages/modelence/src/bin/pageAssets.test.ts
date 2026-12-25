import { describe, expect, it } from 'vitest';
import { pageAssets } from './pageAssets';

const ORIGINS = ['http://127.0.0.1:4000', 'http://localhost:4000'];

describe('pageAssets', () => {
  it('lists the scripts and stylesheets of the page once each', () => {
    const html = `
      <link rel="stylesheet" href="/assets/index-1.css">
      <link rel="icon" href="/favicon.svg">
      <link rel="canonical" href="/">
      <script type="module" crossorigin src="/assets/index-2.js?v=1&amp;w=2"></script>
      <SCRIPT SRC='/assets/upper.js' async></SCRIPT>
      <script src=/assets/bare.js></script>
      <script src="/assets/bare.js"></script>
      <script nomodule src="/assets/legacy.js"></script>
      <script>console.log('inline')</script>`;
    expect(pageAssets(html, ORIGINS)).toEqual([
      '/assets/index-1.css',
      '/assets/index-2.js?v=1&w=2',
      '/assets/upper.js',
      '/assets/bare.js',
    ]);
  });

  it('leaves out other origins but not absolute URLs of the app itself', () => {
    const html = `
      <script src="https://cdn.example.com/lib.js"></script>
      <script src="//cdn.example.com/other.js"></script>
      <script src="data:text/javascript,1"></script>
      <script src="http://[broken"></script>
      <script src="http://localhost:4000/own.js"></script>`;
    expect(pageAssets(html, ORIGINS)).toEqual(['/own.js']);
  });

  it('resolves relative URLs, against <base> when there is one', () => {
    const tags = '<script src="main.js"></script><script src="./a/b.js"></script>';
    expect(pageAssets(tags, ORIGINS)).toEqual(['/main.js', '/a/b.js']);
    expect(pageAssets(`<base href="/app/">${tags}`, ORIGINS)).toEqual([
      '/app/main.js',
      '/app/a/b.js',
    ]);
    expect(pageAssets(`<base href="https://cdn.example.com/">${tags}`, ORIGINS)).toEqual([]);
  });

  it('ignores markup in comments and inline scripts', () => {
    const html = `
      <!--[if lt IE 9]><script src="/shim.js"></script><![endif]-->
      <script>const tag = '<link rel="stylesheet" href="/quoted.css">';</script>
      <script src="/real.js"></script>`;
    expect(pageAssets(html, ORIGINS)).toEqual(['/real.js']);
  });

  it('decodes numeric character references, as template engines write them', () => {
    const html =
      '<script src="&#x2F;app.js?a=1&#38;b=2"></script><script src="&#47;b.js?c=&amp;#47;"></script>';
    expect(pageAssets(html, ORIGINS)).toEqual(['/app.js?a=1&b=2', '/b.js?c=&']);
  });

  it('does not take custom elements for scripts, links or <base>', () => {
    const html = `
      <base-button href="/pricing/"></base-button>
      <script-loader src="/not-a-script.js"></script-loader>
      <link-card rel="stylesheet" href="/not-a-style.css"></link-card>
      <script src="./a.js"></script>`;
    expect(pageAssets(html, ORIGINS)).toEqual(['/a.js']);
  });

  it('uses only the first <base>', () => {
    const html = '<base href="/one/"><base href="/two/"><script src="a.js"></script>';
    expect(pageAssets(html, ORIGINS)).toEqual(['/one/a.js']);
  });
});
