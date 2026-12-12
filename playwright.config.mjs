import { defineConfig } from '@playwright/test'

export default defineConfig({
  testDir: './tests/browser',
  timeout: 60_000,
  use: {
    baseURL: 'http://127.0.0.1:4173',
    ...(process.env.YT_JAM_BROWSER_CHANNEL ? { channel: process.env.YT_JAM_BROWSER_CHANNEL } : {}),
  },
  webServer: {
    command: 'npm run dev -- --host ' + (process.env.YT_JAM_LAN_HOST ? '0.0.0.0' : '127.0.0.1') + ' --port 4173 --strictPort',
    url: 'http://127.0.0.1:4173',
    env: { VITE_USE_EMULATORS: 'true' },
    reuseExistingServer: false,
  },
})
