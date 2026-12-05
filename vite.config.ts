import preact from '@preact/preset-vite';
import { defineConfig } from 'vite';

export default defineConfig({
  root: 'site',
  plugins: [preact()],
  worker: { format: 'es' },
  server: {
    // The decoder lives in codecs/, outside the site root.
    fs: { allow: ['..'] },
  },
  build: {
    outDir: '../dist',
    emptyOutDir: true,
    target: 'esnext',
  },
  test: {
    include: ['src/**/*.test.ts'],
    testTimeout: 60000,
  },
});
