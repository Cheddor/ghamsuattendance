const logger = require('./logger');

async function reportError(error, context = {}) {
    const webhook = process.env.ERROR_MONITORING_WEBHOOK_URL;
    if (!webhook) return;

    try {
        await fetch(webhook, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                source: 'ghamsu-attendance',
                environment: process.env.NODE_ENV || 'development',
                message: error?.message || String(error),
                stack: error?.stack,
                ...context
            }),
            signal: AbortSignal.timeout(3000)
        });
    } catch (monitoringError) {
        logger.warn('error_monitoring_delivery_failed', { message: monitoringError.message });
    }
}

module.exports = { reportError };
