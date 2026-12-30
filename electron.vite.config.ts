import react from '@vitejs/plugin-react';
import { defineConfig } from 'electron-vite';

export default defineConfig({
  main: {},
  // A sandboxed preload must be CommonJS.
  preload: { build: { rollupOptions: { output: { format: 'cjs', entryFileNames: 'index.cjs' } } } },
  // The CSP allows fonts from files only, never from data: URLs.
  // `license` lists the licences of the bundled packages, which the app must ship.
  renderer: { plugins: [react()], build: { assetsInlineLimit: 0, license: true } },
});
