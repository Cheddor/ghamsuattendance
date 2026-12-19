const crypto = require('crypto');
const logger = require('../services/logger');
const metrics = require('../services/metrics');

function requestLogging(req, res, next) {
    const suppliedId = req.get('x-request-id');
    req.requestId = suppliedId && /^[a-zA-Z0-9._:-]{1,100}$/.test(suppliedId)
        ? suppliedId
        : crypto.randomUUID();
    res.setHeader('x-request-id', req.requestId);
    const startedAt = process.hrtime.bigint();

    res.on('finish', () => {
        const durationMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
        logger.info('http_request', {
            request_id: req.requestId,
            method: req.method,
            path: req.originalUrl,
            status: res.statusCode,
            duration_ms: Math.round(durationMs)
        });
        metrics.observeRequest(req.method, req.path, res.statusCode);
    });
    next();
}

module.exports = requestLogging;
