import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    environment: 'node',
    testTimeout: 20000,
    // Setup that builds a context and an app can pass 10 s when every file runs at once.
    hookTimeout: 30000,
  },
});
