import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  plugins: [react()],
  // An inline PostCSS config keeps Vite from searching parent directories for one.
  css: { postcss: {} },
  build: { outDir: 'dist', emptyOutDir: true, assetsInlineLimit: 0 },
  server: { port: 5173, proxy: { '/api': { target: `http://localhost:${process.env.PORT ?? 8787}`, changeOrigin: true } } },
});
