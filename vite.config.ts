/// <reference types="vitest/config" />
import { defineConfig } from 'vite';

export default defineConfig({
  // Relative Pfade, damit der Build auch in Unterordnern (z.B. GitHub Pages) läuft.
  base: './',
  // Eine App in einem Bundle (PWA, offline im Cache): erst ab 800 kB warnen
  build: { target: 'es2022', chunkSizeWarningLimit: 800 },
  // Desktop-App (src-tauri/): Rust-Build nicht beobachten, fester Port für tauri dev
  server: { port: 5173, watch: { ignored: ['**/src-tauri/**'] } },
  // Unit-Tests; die End-to-End-Tests in e2e/ laufen mit Playwright (npm run e2e)
  test: { include: ['tests/**/*.test.ts'] },
});
