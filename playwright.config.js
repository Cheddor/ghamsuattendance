const { defineConfig } = require('playwright/test');

module.exports = defineConfig({
    testDir: './test/e2e',
    timeout: 30_000,
    use: { baseURL: 'http://127.0.0.1:18100', trace: 'retain-on-failure', screenshot: 'only-on-failure' },
    webServer: {
        command: 'node server.js',
        url: 'http://127.0.0.1:18100/',
        port: 18100,
        reuseExistingServer: !process.env.CI,
        timeout: 30_000,
        env: { ...process.env, PORT: '18100', NODE_ENV: 'test' }
    }
});
