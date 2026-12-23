import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // test/main.test.ts runs the binary as it ships, dist/main.js, so it is built first.
    globalSetup: ['./test/build.ts'],
  },
});
