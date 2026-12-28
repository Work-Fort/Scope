import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { installExternalLinkHandler, installFileLinkHandler, linkLeavingApp } from './mobile';

const app = { href: 'http://tauri.localhost/forts/default/chat', protocol: 'http:', host: 'tauri.localhost' };
const media = 'http://127.0.0.1:4567/forts/default/api/sharkfin/media/att_1?exp=1&disp=attachment&sig=a';

describe('linkLeavingApp', () => {
  it('keeps the app, empty frames, its own blobs and javascript: links in the page', () => {
    for (const href of [
      '/forts/default/chat',
      '#top',
      'http://tauri.localhost/x?y=1',
      'about:blank',
      'blob:http://tauri.localhost/2b5a7f9e',
      'javascript:void(0)',
      'http://[bad',
    ]) {
      expect(linkLeavingApp(href, app), href).toBeNull();
    }
  });

  it('reports everything else for Rust to decide', () => {
    for (const href of [
      'https://example.com/a?b=1',
      'http://example.com/',
      'mailto:someone@example.com',
      'https://tauri.localhost/x',
      'http://tauri.localhost:8080/',
      media,
      'file:///etc/passwd',
      'data:text/html,x',
      'blob:https://example.com/abc',
      'workfort://open?route=/chat',
    ]) {
      expect(linkLeavingApp(href, app)?.href, href).toBe(new URL(href).href);
    }
  });
});

describe('installExternalLinkHandler', () => {
  const open = vi.fn();
  const nativeOpen = vi.fn(() => null);
  const { open: realOpen } = window;
  /** Whether the last click reached the window still to be followed. */
  let followed = false;

  beforeAll(() => {
    window.open = nativeOpen;
    installExternalLinkHandler(open);
    // Runs after the handler; keeps jsdom from navigating.
    window.addEventListener('click', (e) => {
      followed = !e.defaultPrevented;
      e.preventDefault();
    });
  });

  afterAll(() => {
    window.open = realOpen;
  });

  afterEach(() => {
    open.mockClear();
    nativeOpen.mockClear();
    document.body.innerHTML = '';
  });

  /** Clicks a link; true when the WebView would follow it. */
  function click(href: string, target = '', parent: ParentNode = document.body): boolean {
    const a = document.createElement('a');
    a.href = href;
    if (target) a.target = target;
    const label = document.createElement('span');
    a.append(label);
    parent.append(a);
    label.dispatchEvent(new MouseEvent('click', { bubbles: true, composed: true, cancelable: true }));
    return followed;
  }

  it('hands clicked external links to Rust, with or without a new window', () => {
    expect(click('https://example.com/a', '_blank')).toBe(false);
    expect(click('https://example.com/b')).toBe(false);
    expect(click('mailto:a@example.com')).toBe(false);
    const host = document.createElement('div');
    document.body.append(host);
    expect(click('https://example.com/c', '_blank', host.attachShadow({ mode: 'open' }))).toBe(
      false,
    );
    expect(open.mock.calls).toEqual([
      ['https://example.com/a'],
      ['https://example.com/b'],
      ['mailto:a@example.com'],
      ['https://example.com/c'],
    ]);
  });

  it('hands media files and blocked schemes to Rust too, never to the WebView', () => {
    expect(click(media, '_blank')).toBe(false);
    expect(click('file:///etc/passwd')).toBe(false);
    expect(open.mock.calls).toEqual([[media], ['file:///etc/passwd']]);
  });

  it('leaves the app’s own links, javascript: links and handled clicks alone', () => {
    expect(click(`${location.origin}/chat`)).toBe(true);
    expect(click('javascript:void(0)')).toBe(true);
    const a = document.createElement('a');
    a.href = 'https://example.com/';
    a.addEventListener('click', (e) => e.preventDefault());
    document.body.append(a);
    a.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    expect(followed).toBe(false);
    expect(open).not.toHaveBeenCalled();
  });

  it('routes window.open the same way', () => {
    expect(window.open('https://example.com/w', '_blank', 'noopener')).toBeNull();
    expect(open).toHaveBeenCalledWith('https://example.com/w');
    window.open(`${location.origin}/chat`, '_self');
    window.open();
    expect(nativeOpen.mock.calls).toEqual([
      [`${location.origin}/chat`, '_self', undefined],
      [undefined, undefined, undefined],
    ]);
    expect(open).toHaveBeenCalledTimes(1);
  });
});

describe('installFileLinkHandler', () => {
  it('navigates to a service file with a download attribute, and leaves other links alone', () => {
    const navigate = vi.fn();
    installFileLinkHandler(navigate);
    const click = (href: string, download: boolean) => {
      const a = document.createElement('a');
      a.href = href;
      if (download) a.download = '';
      document.body.append(a);
      const event = new MouseEvent('click', { bubbles: true, cancelable: true, composed: true });
      // jsdom can't navigate.
      a.addEventListener('click', (e) => { if (!download) e.preventDefault(); });
      a.dispatchEvent(event);
      a.remove();
      return event.defaultPrevented;
    };
    expect(click('/forts/home/api/chat/media/1', true)).toBe(true);
    expect(navigate.mock.calls).toEqual([[`${location.origin}/forts/home/api/chat/media/1`]]);
    click('/forts/home/api/chat/media/1', false);
    click('blob:nothing', true);
    click('https://storage.example/forts/home/api/x', true);
    expect(navigate).toHaveBeenCalledTimes(1);
  });
});
