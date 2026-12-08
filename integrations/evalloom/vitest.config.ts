import { defineConfig } from 'vitest/config';

export default defineConfig({
  cacheDir: '../../node_modules/.vitest-cache/evalloom-integration',
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts'],
  },
});
