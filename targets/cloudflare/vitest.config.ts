import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

// The session vectors' fleet, served in tests only; wrangler.jsonc lists none.
const fleets = { fleets: [{ id: '6f1d3c1e-9a4b-4c55-8e2a-3b7d9f0a1c24' }] };
// An operator token for tests only, plainly not one any deployment holds; test/worker.test.ts
// presents it.
const operatorToken = 'TEST-ONLY-FAKE-OPERATOR-TOKEN-000000000000000000';

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: './wrangler.jsonc' },
      miniflare: {
        bindings: {
          NEURON_FLEETS: JSON.stringify(fleets),
          NEURON_OPERATOR_TOKEN: operatorToken,
        },
      },
    }),
  ],
});
