import { describe, expect, it } from 'vitest';
import { createApp } from './app.js';

describe('createApp', () => {
  const app = createApp();

  it('reports health', async () => {
    const res = await app.request('/health');

    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('application/json');
    expect(await res.json()).toStrictEqual({ status: 'ok' });
  });

  it('serves its OpenAPI 3.1 document', async () => {
    const res = await app.request('/openapi.json');

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      openapi: expect.stringMatching(/^3\.1/),
      paths: { '/health': { get: expect.any(Object) } },
    });
  });

  it('returns 404 for an unknown path', async () => {
    const res = await app.request('/nope');

    expect(res.status).toBe(404);
  });
});
