const assert = require('node:assert/strict');
const { test } = require('node:test');
const { sendEmail } = require('../services/email');

test('email delivery stays paused even when credentials are configured', async () => {
    const originalKey = process.env.BREVO_API_KEY;
    const originalFrom = process.env.EMAIL_FROM;
    process.env.BREVO_API_KEY = 'test-key';
    process.env.EMAIL_FROM = 'test@example.test';
    try {
        await assert.rejects(
            sendEmail({ to: 'member@example.test', subject: 'Test', html: 'Test' }),
            error => error.code === 'EMAIL_DELIVERY_PAUSED'
        );
    } finally {
        if (originalKey === undefined) delete process.env.BREVO_API_KEY;
        else process.env.BREVO_API_KEY = originalKey;
        if (originalFrom === undefined) delete process.env.EMAIL_FROM;
        else process.env.EMAIL_FROM = originalFrom;
    }
});
