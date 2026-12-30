const { defineConfig } = require('@playwright/test');

module.exports = defineConfig({
  testDir: './test/e2e',
  timeout: 30_000,
  use: {
    baseURL: 'http://127.0.0.1:18100',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  webServer: {
    command: 'node server.js',
    url: 'http://127.0.0.1:18100',
    reuseExistingServer: !process.env.CI,
    timeout: 30_000,
    env: {
      ...process.env,
      PORT: '18100',
      NODE_ENV: 'test',
      TEST_SESSION_STORE: 'memory',
      SESSION_SECRET: 'playwright-test-session-secret',
      ADMIN_PASSWORD: 'PlaywrightAdmin123!',
      ADMIN_EMAIL: 'playwright-admin@example.test',
      EMAIL_USER: 'playwright@example.test',
      EMAIL_PASS: 'playwright-test-password',
      QR_SECRET: 'playwright-test-qr-secret',
      DATABASE_URL: 'postgres://test:test@127.0.0.1:5432/test'
    },
  },
});