import { readFileSync } from 'node:fs';
import path from 'node:path';
import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import wasm from 'vite-plugin-wasm';
import { nimiAppVitePlugin } from '@nimiplatform/app-tools/vite';

export default defineConfig(({ mode }) => ({
  base: './',
  publicDir: 'classic/apps/web/public',
  resolve: {
    alias: { '@': path.resolve('classic/apps/web/src') },
    dedupe: ['react', 'react-dom', 'react/jsx-runtime'],
  },
  plugins: [
    nimiAppVitePlugin({
      root: import.meta.dirname,
      env: { ...loadEnv(mode, import.meta.dirname, ''), ...process.env },
      release: mode === 'web-release',
      credentialMode: 'same-origin-cookie',
    }),
    react(),
    wasm(),
    tailwindcss(),
    {
      name: 'opencut-license',
      generateBundle() {
        this.emitFile({ type: 'asset', fileName: 'licenses/OpenCut-Classic.txt', source: readFileSync('classic/LICENSE') });
      },
    },
  ],
  build: {
    target: 'esnext',
    outDir: mode === 'web' || mode === 'web-release' ? 'dist-web' : 'dist/renderer',
    emptyOutDir: true,
  },
  optimizeDeps: { entries: ['index.html'], exclude: ['opencut-wasm'] },
  server: { watch: { ignored: ['**/.nimi/local/**', '**/dist-web/**'] } },
}));
