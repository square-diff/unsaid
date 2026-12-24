import { defineConfig } from '@playwright/test'

export default defineConfig({
  testDir: 'e2e',
  fullyParallel: true,
  timeout: 60_000,
  use: { baseURL: 'http://localhost:4178', channel: process.env.CI ? undefined : 'chrome', viewport: { width: 1360, height: 860 }, serviceWorkers: 'block' },
  webServer: { command: 'npx vite preview --port 4178 --strictPort', port: 4178, reuseExistingServer: false },
})
