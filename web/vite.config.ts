/// <reference types="vitest/config" />
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(
  fs.readFileSync(path.resolve(__dirname, './package.json'), 'utf8'),
) as { version?: string };

export default defineConfig({
  plugins: [react()],
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version || ''),
  },
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },
  build: {
    // Tauri 2 CSP omits `font-src data:`, so never inline .woff2 files as base64 data URIs.
    assetsInlineLimit: (filePath: string) => (filePath.endsWith('.woff2') ? false : undefined),
    rollupOptions: {
      output: {
        manualChunks(id: string) {
          if (!id.includes('node_modules')) return undefined;
          const normalized = id.replace(/\\/g, '/');
          if (normalized.includes('/lucide-react/')) return 'vendor-icons';
          if (normalized.includes('/axios/') || normalized.includes('/@tauri-apps/')) {
            return 'vendor-transport';
          }
          if (
            normalized.includes('/@radix-ui/')
            || normalized.includes('/vaul/')
            || normalized.includes('/cmdk/')
            || normalized.includes('/sonner/')
            || normalized.includes('/class-variance-authority/')
          ) {
            return 'vendor-ui';
          }
          if (normalized.includes('/@tanstack/') || normalized.includes('/zustand/')) {
            return 'vendor-data';
          }
          if (
            normalized.includes('/react-dom/')
            || normalized.includes('/react-router-dom/')
            || normalized.includes('/react-router/')
            || normalized.includes('/@remix-run/router/')
            || normalized.includes('/scheduler/')
            || normalized.includes('/node_modules/react/')
          ) {
            return 'vendor-react';
          }
          return undefined;
        },
      },
    },
  },
  test: {
    environment: 'jsdom',
    setupFiles: ['./src/test/setup.ts'],
  },
  server: {
    port: 3000,
    strictPort: true,
    proxy: {
      '/api': {
        target: 'http://localhost:5000',
        changeOrigin: true,
      },
    },
  },
});
