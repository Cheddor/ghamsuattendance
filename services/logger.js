const SENSITIVE_KEYS = /password|secret|token|authorization|cookie|smtp|database_url/i;

function sanitize(value, depth = 0) {
    if (depth > 3 || value === null || value === undefined) return value;
    if (typeof value !== 'object') return value;
    if (Array.isArray(value)) return value.slice(0, 20).map(item => sanitize(item, depth + 1));

    return Object.fromEntries(Object.entries(value).map(([key, item]) => [
        key,
        SENSITIVE_KEYS.test(key) ? '[REDACTED]' : sanitize(item, depth + 1)
    ]));
}

function write(level, event, fields = {}) {
    const record = {
        timestamp: new Date().toISOString(),
        level,
        event,
        ...sanitize(fields)
    };
    const output = JSON.stringify(record);
    if (level === 'error') console.error(output);
    else if (level === 'warn') console.warn(output);
    else console.log(output);
}

module.exports = {
    info: (event, fields) => write('info', event, fields),
    warn: (event, fields) => write('warn', event, fields),
    error: (event, fields) => write('error', event, fields)
};
