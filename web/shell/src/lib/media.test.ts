import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  bodyToText,
  createWorkFortMedia,
  installMediaLinkHandler,
  MEDIA_SECRET_HEADER,
} from './mobile';

const media = createWorkFortMedia({ port: 4567, secret: 's3cret' });

describe('createWorkFortMedia', () => {
  it('builds loopback addresses and the secret header', () => {
    expect(media.baseUrl('default', 'sharkfin')).toBe(
      'http://127.0.0.1:4567/forts/default/api/sharkfin',
    );
    expect(media.uploadHeaders).toEqual({ [MEDIA_SECRET_HEADER]: 's3cret' });
  });

  it('escapes names so that they stay one path segment', () => {
    expect(media.baseUrl('a/b', 'x y')).toBe('http://127.0.0.1:4567/forts/a%2Fb/api/x%20y');
  });
});

describe('installMediaLinkHandler', () => {
  const navigate = vi.fn();
  installMediaLinkHandler(media, navigate);

  afterEach(() => {
    navigate.mockClear();
    document.body.innerHTML = '';
  });

  function click(href: string, target: string, parent: ParentNode = document.body): boolean {
    const a = document.createElement('a');
    a.href = href;
    a.target = target;
    const label = document.createElement('span');
    a.append(label);
    parent.append(a);
    return label.dispatchEvent(
      new MouseEvent('click', { bubbles: true, composed: true, cancelable: true }),
    );
  }
  const file = `${media.baseUrl('default', 'sharkfin')}/media/att_1?exp=1&disp=attachment&sig=a%2Bb`;

  it('navigates for new-window media links, also inside shadow roots', () => {
    expect(click(file, '_blank')).toBe(false);
    const host = document.createElement('div');
    document.body.append(host);
    expect(click(file, '_blank', host.attachShadow({ mode: 'open' }))).toBe(false);
    expect(navigate.mock.calls).toEqual([[file], [file]]);
  });

  it('leaves other links alone', () => {
    click(`${location.href}#x`, '_blank');
    expect(navigate).not.toHaveBeenCalled();
  });
});

describe('bodyToText', () => {
  it('keeps text bodies intact', async () => {
    const json = '﻿{"a":"é"}';
    expect((await bodyToText(json)).text).toBe(json);
    expect((await bodyToText(new TextEncoder().encode(json))).text).toBe(json);
    expect((await bodyToText(new URLSearchParams({ a: '1 2' }))).text).toBe('a=1+2');
  });

  it('rejects binary bodies instead of corrupting them', async () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0xff, 0x00]);
    await expect(bodyToText(png)).rejects.toThrow(/__WORKFORT_MEDIA__/);
  });
});
