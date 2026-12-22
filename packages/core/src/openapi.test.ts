import { describe, expect, it } from 'vitest';
import committed from '../../../openapi/neuron.openapi.json' with { type: 'json' };
import { createApp, openApiDocument } from './app.js';

describe('committed OpenAPI document', () => {
  it('matches the document the app generates (run `npm run openapi:write` after changing the API)', () => {
    expect(openApiDocument()).toStrictEqual(committed);
  });

  it('is what the app serves at /openapi.json', async () => {
    const res = await createApp().request('/openapi.json');

    expect(await res.json()).toStrictEqual(committed);
  });
});
