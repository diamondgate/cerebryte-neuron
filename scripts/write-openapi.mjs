// Writes the app's OpenAPI document to openapi/neuron.openapi.json from core's compiled output.
// Usage: npm run openapi:write   (builds core first; then commit the file)
import { writeFileSync } from 'node:fs';
import { URL } from 'node:url';
import { openApiDocument } from '../packages/core/dist/index.js';

const target = new URL('../openapi/neuron.openapi.json', import.meta.url);
writeFileSync(target, `${JSON.stringify(openApiDocument(), null, 2)}\n`);
