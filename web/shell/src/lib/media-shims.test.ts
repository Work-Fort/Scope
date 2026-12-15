import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  MEDIA_SECRET_HEADER,
  installMediaShims,
  rawQuery,
  rewriteMediaUrl,
  rewriteUploadUrl,
} from './mobile';

const linux = {
  href: 'tauri://localhost/chat',
  protocol: 'tauri:',
  hostname: 'localhost',
  host: 'localhost',
};
const android = {
  href: 'http://tauri.localhost/chat',
  protocol: 'http:',
  hostname: 'tauri.localhost',
  host: 'tauri.localhost',
};
const browser = {
  href: 'https://scope.example/chat',
  protocol: 'https:',
  hostname: 'scope.example',
  host: 'scope.example',
};
const SIGNED = '?exp=1765843200&disp=inline&sig=AbC-_d%2Bx%3D%3D~.9';
const MEDIA = `/forts/default/api/sharkfin/media/att_0a1b${SIGNED}`;
const UPLOAD = '/forts/default/api/sharkfin/api/v1/channels/general/attachments';

describe('rawQuery', () => {
  it('returns the query exactly as written', () => {
    expect(rawQuery(MEDIA)).toBe(SIGNED);
    expect(rawQuery('/a?x=%2B#frag')).toBe('?x=%2B');
    expect(rawQuery('/a')).toBe('');
  });
});

describe('rewriteMediaUrl', () => {
  it('sends signed media on the app origin to the loopback, query intact', () => {
    expect(rewriteMediaUrl(MEDIA, linux, 4242)).toBe(`http://127.0.0.1:4242${MEDIA}`);
    expect(rewriteMediaUrl(`tauri://localhost${MEDIA}`, linux, 4242)).toBe(
      `http://127.0.0.1:4242${MEDIA}`,
    );
    expect(rewriteMediaUrl(MEDIA, android, 4242)).toBe(`http://127.0.0.1:4242${MEDIA}`);
  });

  it('leaves everything else alone', () => {
    expect(rewriteMediaUrl(MEDIA, linux, 0)).toBe(MEDIA);
    expect(rewriteMediaUrl(MEDIA, browser, 4242)).toBe(MEDIA);
    const unsigned = '/forts/default/api/sharkfin/media/att_0a1b?exp=1';
    expect(rewriteMediaUrl(unsigned, linux, 4242)).toBe(unsigned);
    const direct = `https://comms.example/media/att_0a1b${SIGNED}`;
    expect(rewriteMediaUrl(direct, linux, 4242)).toBe(direct);
    expect(rewriteMediaUrl('blob:tauri://localhost/123', linux, 4242)).toBe(
      'blob:tauri://localhost/123',
    );
  });
});

describe('rewriteUploadUrl', () => {
  it('only matches POST to the attachment route on the app origin', () => {
    expect(rewriteUploadUrl(UPLOAD, 'post', linux, 4242)).toBe(`http://127.0.0.1:4242${UPLOAD}`);
    expect(rewriteUploadUrl(UPLOAD, 'PUT', linux, 4242)).toBeNull();
    expect(rewriteUploadUrl(UPLOAD, 'POST', browser, 4242)).toBeNull();
    expect(rewriteUploadUrl(UPLOAD, 'POST', linux, 0)).toBeNull();
    expect(
      rewriteUploadUrl('/forts/default/api/sharkfin/api/v1/messages', 'POST', linux, 4242),
    ).toBeNull();
  });
});

describe('installMediaShims', () => {
  const calls: { open: unknown[][]; send: unknown[]; headers: [string, string][] } = {
    open: [],
    send: [],
    headers: [],
  };
  const proto = window.XMLHttpRequest.prototype;
  const saved = {
    open: proto.open,
    send: proto.send,
    setRequestHeader: proto.setRequestHeader,
  };

  beforeAll(() => {
    // Stand-ins for the native XHR methods, recording what reaches them.
    proto.open = function (...args: unknown[]) {
      calls.open.push(args);
    } as typeof proto.open;
    proto.send = function (body?: unknown) {
      calls.send.push(body);
    } as typeof proto.send;
    proto.setRequestHeader = function (name: string, value: string) {
      calls.headers.push([name, value]);
    };
    installMediaShims(window, () => ({ port: 4242, secret: 's3cret' }), () => linux);
  });

  afterAll(() => {
    Object.assign(proto, saved);
  });

  it('routes XHR uploads to the loopback with the secret and an untouched body', () => {
    const file = new File([new Uint8Array([0, 255, 1, 254])], 'shot.png', { type: 'image/png' });
    const form = new FormData();
    form.append('file', file);
    const xhr = new XMLHttpRequest();
    xhr.open('POST', UPLOAD);
    xhr.send(form);
    expect(calls.open.at(-1)).toEqual(['POST', `http://127.0.0.1:4242${UPLOAD}`]);
    expect(calls.headers.at(-1)).toEqual([MEDIA_SECRET_HEADER, 's3cret']);
    expect(calls.send.at(-1)).toBe(form);

    const raw = new XMLHttpRequest();
    raw.open('POST', UPLOAD, true);
    raw.send(file);
    expect(calls.open.at(-1)).toEqual(['POST', `http://127.0.0.1:4242${UPLOAD}`, true]);
    expect(calls.send.at(-1)).toBe(file);
  });

  it('leaves other XHRs alone and never leaks the secret', () => {
    const before = calls.headers.length;
    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/forts/default/api/sharkfin/api/v1/messages');
    xhr.send('{}');
    expect(calls.open.at(-1)).toEqual(['POST', '/forts/default/api/sharkfin/api/v1/messages']);
    expect(calls.headers.length).toBe(before);

    // Reusing an upload XHR for something else clears its upload mark.
    xhr.open('POST', UPLOAD);
    xhr.open('GET', '/forts/default/api/sharkfin/api/v1/channels');
    xhr.send();
    expect(calls.headers.length).toBe(before);
  });

  it('rewrites src on video, audio and source, via property and setAttribute', () => {
    const video = document.createElement('video');
    video.src = MEDIA;
    expect(video.getAttribute('src')).toBe(`http://127.0.0.1:4242${MEDIA}`);

    const audio = document.createElement('audio');
    audio.setAttribute('src', MEDIA);
    expect(audio.getAttribute('src')).toBe(`http://127.0.0.1:4242${MEDIA}`);

    const source = document.createElement('source');
    source.setAttribute('SRC', MEDIA);
    expect(source.getAttribute('src')).toBe(`http://127.0.0.1:4242${MEDIA}`);

    // Images keep the custom protocol; other attributes are untouched.
    const img = document.createElement('img');
    img.setAttribute('src', MEDIA);
    expect(img.getAttribute('src')).toBe(MEDIA);
    video.setAttribute('poster', MEDIA);
    expect(video.getAttribute('poster')).toBe(MEDIA);

    expect(window.WorkFortMedia?.resolveUrl(MEDIA)).toBe(`http://127.0.0.1:4242${MEDIA}`);
  });
});
