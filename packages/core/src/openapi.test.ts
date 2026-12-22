import { describe, expect, it } from 'vitest';
import committed from '../../../openapi/neuron.openapi.json' with { type: 'json' };
import { createApp, openApiDocument } from './app.js';
import { parseConfig } from './config.js';

describe('committed OpenAPI document', () => {
  it('matches the document the app generates (run `npm run openapi:write` after changing the API)', () => {
    expect(openApiDocument()).toStrictEqual(committed);
  });

  it('is what the app serves at /openapi.json, whatever fleets it serves', async () => {
    const config = parseConfig('{"fleets":[{"id":"6f1d3c1e-9a4b-4c55-8e2a-3b7d9f0a1c24"}]}');
    const res = await createApp(config).request('/openapi.json');

    expect(await res.json()).toStrictEqual(committed);
  });
});
