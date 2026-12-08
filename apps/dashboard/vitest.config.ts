import { defineConfig } from 'vitest/config';

export default defineConfig({
  cacheDir: '../../node_modules/.vitest-cache/dashboard',
  test: {
    environment: 'node',
    include: ['src/**/*.spec.ts'],
  },
});
