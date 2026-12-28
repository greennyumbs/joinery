import react from '@vitejs/plugin-react';
import { defineConfig } from 'electron-vite';

export default defineConfig({
  main: {},
  // A sandboxed preload must be CommonJS.
  preload: { build: { rollupOptions: { output: { format: 'cjs', entryFileNames: 'index.cjs' } } } },
  // The CSP allows fonts from files only, never from data: URLs.
  renderer: { plugins: [react()], build: { assetsInlineLimit: 0 } },
});
