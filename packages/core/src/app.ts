import { createRoute, OpenAPIHono, z } from '@hono/zod-openapi';
import { VERSION } from './version.js';

const healthRoute = createRoute({
  method: 'get',
  path: '/health',
  responses: {
    200: {
      description: 'The service is up',
      content: { 'application/json': { schema: z.object({ status: z.literal('ok') }) } },
    },
  },
});

export function createApp() {
  const app = new OpenAPIHono();

  app.openapi(healthRoute, (c) => c.json({ status: 'ok' as const }, 200));
  app.doc31('/openapi.json', {
    openapi: '3.1.0',
    info: { title: 'Cerebryte Neuron', version: VERSION },
  });

  return app;
}
