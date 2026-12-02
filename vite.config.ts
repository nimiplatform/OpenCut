import { readFileSync } from 'node:fs';
import path from 'node:path';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import wasm from 'vite-plugin-wasm';

export default defineConfig({
  base: './',
  publicDir: 'classic/apps/web/public',
  resolve: {
    alias: { '@': path.resolve('classic/apps/web/src') },
    dedupe: ['react', 'react-dom', 'react/jsx-runtime'],
  },
  plugins: [react(), wasm(), tailwindcss(), {
    name: 'opencut-license',
    generateBundle() { this.emitFile({ type: 'asset', fileName: 'licenses/OpenCut-Classic.txt', source: readFileSync('classic/LICENSE') }); },
  }],
  build: { target: 'esnext', outDir: 'dist/renderer', emptyOutDir: true },
  optimizeDeps: { entries: ['index.html'], exclude: ['opencut-wasm'] },
  server: { watch: { ignored: ['**/.nimi/local/**', '**/dist-web/**'] } },
});
