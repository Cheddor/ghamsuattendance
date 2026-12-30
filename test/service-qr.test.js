const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createServiceQrToken, verifyServiceQrToken } = require('../services/service-qr');

const secret = 'service-qr-test-secret';

test('service QR tokens are shared within a 30-second window and rotate at its boundary', () => {
    const first = createServiceQrToken(42, secret, 29_999);
    const sameWindow = createServiceQrToken(42, secret, 15_000);
    const nextWindow = createServiceQrToken(42, secret, 30_000);

    assert.equal(first, sameWindow);
    assert.notEqual(first, nextWindow);
    assert.deepEqual(verifyServiceQrToken(first, secret, 30_000), { eventId: 42, expired: false });
    assert.equal(verifyServiceQrToken(first, secret, 60_000).expired, true);
    assert.equal(verifyServiceQrToken(`${first}x`, secret, 29_999), null);
});
