/// <reference types="vitest/config" />
import { defineConfig } from 'vite';

export default defineConfig({
  // Relative Pfade, damit der Build auch in Unterordnern (z.B. GitHub Pages) läuft.
  base: './',
  build: { target: 'es2022' },
  // Unit-Tests; die End-to-End-Tests in e2e/ laufen mit Playwright (npm run e2e)
  test: { include: ['tests/**/*.test.ts'] },
});
