// End-to-End-Tests: komplette Song-Durchläufe im Handy-Querformat (Android-Größe, Touch).
//
//   npm run e2e            baut die App, startet vite preview und lässt alle Specs laufen
//   npm run e2e -- --ui    interaktiv
//
// Der Chromium-Fake-Eingang (--use-fake-device-for-media-stream) liefert ein Piepsen als
// Mikrofonsignal, damit Aufnahmen headless funktionieren.
import { defineConfig } from '@playwright/test';

const PORT = 4173;

export default defineConfig({
  testDir: 'e2e',
  timeout: 90_000,
  expect: { timeout: 10_000 },
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  workers: process.env.CI ? 2 : undefined,
  reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : 'list',
  use: {
    baseURL: `http://localhost:${PORT}/`,
    viewport: { width: 780, height: 360 },
    hasTouch: true,
    isMobile: true,
    deviceScaleFactor: 1,
    locale: 'de-DE',
    permissions: ['microphone'],
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    launchOptions: {
      args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required'],
    },
  },
  projects: [{ name: 'phone-landscape', use: { browserName: 'chromium' } }],
  webServer: {
    command: `npx vite build && npx vite preview --port ${PORT} --strictPort`,
    url: `http://localhost:${PORT}/`,
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
  },
});
