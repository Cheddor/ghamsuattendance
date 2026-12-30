const crypto = require('node:crypto');

const WINDOW_MS = 30_000;

function createServiceQrToken(eventId, secret, now = Date.now()) {
    const window = Math.floor(now / WINDOW_MS);
    const payload = `${eventId}.${window}`;
    const signature = crypto.createHmac('sha256', secret).update(payload).digest('hex');
    return `${payload}.${signature}`;
}

function verifyServiceQrToken(token, secret, now = Date.now(), allowedWindowSkew = 1) {
    if (typeof token !== 'string') return null;
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const [eventId, windowValue, signature] = parts;
    if (!/^[1-9]\d*$/.test(eventId) || !/^\d+$/.test(windowValue) || !/^[a-f\d]{64}$/i.test(signature)) return null;

    const received = Buffer.from(signature, 'hex');
    const expected = Buffer.from(crypto.createHmac('sha256', secret).update(`${eventId}.${windowValue}`).digest('hex'), 'hex');
    if (received.length !== expected.length || !crypto.timingSafeEqual(received, expected)) return null;

    const window = Number(windowValue);
    const currentWindow = Math.floor(now / WINDOW_MS);
    if (!Number.isSafeInteger(window)) return null;
    return { eventId: Number(eventId), expired: Math.abs(currentWindow - window) > allowedWindowSkew };
}

module.exports = { createServiceQrToken, verifyServiceQrToken };
