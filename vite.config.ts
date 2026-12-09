import { defineConfig } from 'vite';

export default defineConfig({
  // Relative Pfade, damit der Build auch in Unterordnern (z.B. GitHub Pages) läuft.
  base: './',
  build: { target: 'es2022' },
});
