import js from '@eslint/js';
import prettier from 'eslint-config-prettier';
import { builtinModules } from 'node:module';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  { ignores: ['**/dist', '**/.wrangler', '**/worker-configuration.d.ts', '**/node_modules'] },
  js.configs.recommended,
  tseslint.configs.recommended,
  {
    rules: {
      '@typescript-eslint/consistent-type-imports': 'error',
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
    },
  },
  {
    files: ['packages/**'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['cloudflare:*', '@cloudflare/*'],
              message: 'core stays runtime-neutral so the generic binary can share it',
            },
            {
              group: ['node:*'],
              message: 'core stays runtime-neutral so the Cloudflare Worker can share it',
            },
          ],
          paths: builtinModules.map((name) => ({
            name,
            message: 'core stays runtime-neutral so the Cloudflare Worker can share it',
          })),
        },
      ],
    },
  },
  prettier,
);
