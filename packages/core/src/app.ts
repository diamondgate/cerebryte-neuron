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

const documentConfig = {
  openapi: '3.1.0',
  info: { title: 'Cerebryte Neuron', version: VERSION },
};

export function createApp() {
  const app = new OpenAPIHono();

  app.openapi(healthRoute, (c) => c.json({ status: 'ok' as const }, 200));
  app.doc31('/openapi.json', documentConfig);

  return app;
}

/** The OpenAPI 3.1 document the app serves at /openapi.json, committed as openapi/neuron.openapi.json. */
export function openApiDocument() {
  return createApp().getOpenAPI31Document(documentConfig);
}
