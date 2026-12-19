import { describe, expect, it } from 'vitest';
import { proxyRequestHeaders, proxyResponse } from './mobile';

describe('proxyResponse', () => {
  it('builds a 204 without a body instead of throwing', async () => {
    const res = proxyResponse({ status: 204, content_type: 'application/json', body: '' });
    expect(res.status).toBe(204);
    expect(res.body).toBeNull();
    expect(await res.text()).toBe('');
  });

  it('keeps the body and content type of other statuses', async () => {
    const res = proxyResponse({ status: 200, content_type: 'application/json', body: '{"theme":"dune"}' });
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('application/json');
    expect(await res.json()).toEqual({ theme: 'dune' });
  });

  it('defaults the content type', () => {
    const res = proxyResponse({ status: 404, content_type: '', body: 'nope' });
    expect(res.headers.get('Content-Type')).toBe('application/octet-stream');
  });

  it('passes end-to-end headers such as ETag through, 304 included', () => {
    const res = proxyResponse({
      status: 304,
      content_type: '',
      body: '',
      headers: [
        ['ETag', '"3"'],
        ['Cache-Control', 'no-cache'],
        ['Content-Type', 'text/plain'],
        ['bad name', 'x'],
      ],
    });
    expect(res.status).toBe(304);
    expect(res.headers.get('ETag')).toBe('"3"');
    expect(res.headers.get('Cache-Control')).toBe('no-cache');
    expect(res.headers.get('Content-Type')).toBe('application/octet-stream');
  });

  it('keeps 412 bodies and ETag', async () => {
    const res = proxyResponse({
      status: 412,
      content_type: 'application/json',
      body: '{"error":"stale"}',
      headers: [['etag', '"4"']],
    });
    expect(res.status).toBe(412);
    expect(res.headers.get('etag')).toBe('"4"');
    expect(await res.json()).toEqual({ error: 'stale' });
  });
});

describe('proxyRequestHeaders', () => {
  it('sends conditional headers and leaves Content-Type to its own argument', () => {
    const headers = new Headers({
      'If-Match': '"3"',
      'Content-Type': 'application/merge-patch+json',
      Accept: 'application/json',
    });
    expect(proxyRequestHeaders(headers)).toEqual([
      ['accept', 'application/json'],
      ['if-match', '"3"'],
    ]);
  });
});
