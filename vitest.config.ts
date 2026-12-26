import { defineConfig } from 'vitest/config';

export default defineConfig({
  // An inline PostCSS config keeps Vite from searching parent directories for one.
  css: { postcss: {} },
  test: { include: ['test/**/*.test.ts'], testTimeout: 20_000 },
});
