import { describe, expect, it } from 'vitest';
import { proxyResponse } from './mobile';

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
});
