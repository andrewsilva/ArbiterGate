import { defineConfig } from 'vitest/config';

export default defineConfig({
  cacheDir: '../../node_modules/.vitest-cache/contracts',
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts'],
  },
});
