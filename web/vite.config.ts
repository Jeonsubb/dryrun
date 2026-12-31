import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

/**
 * Two builds of the same console:
 *   vite build               talks to the server that serves it (web/dist)
 *   vite build --mode pages  brings the server along and runs it in the tab (web/pages),
 *                            static files that work from any path
 */
export default defineConfig(({ mode }) => ({
  root: fileURLToPath(new URL('.', import.meta.url)),
  base: mode === 'pages' ? './' : '/',
  define: { 'import.meta.env.VITE_IN_TAB': JSON.stringify(mode === 'pages') },
  plugins: [react()],
  // An inline PostCSS config keeps Vite from searching parent directories for one.
  css: { postcss: {} },
  worker: { format: 'es' as const },
  build: { outDir: mode === 'pages' ? 'pages' : 'dist', emptyOutDir: true, assetsInlineLimit: 0 },
  server: { port: 5173, proxy: { '/api': { target: `http://localhost:${process.env.PORT ?? 8787}`, changeOrigin: true } } },
}));
