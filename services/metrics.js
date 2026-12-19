const counters = new Map();
const startedAt = Date.now();

function increment(name, value = 1) { counters.set(name, (counters.get(name) || 0) + value); }
function observeRequest(method, path, status) {
    increment('http_requests_total');
    increment(`http_requests_by_method_total{method="${method}"}`);
    increment(`http_responses_by_status_total{status="${status}"}`);
    if (path.startsWith('/api/')) increment('api_requests_total');
}
function prometheus() {
    const lines = [
        '# HELP app_uptime_seconds Application uptime in seconds',
        '# TYPE app_uptime_seconds gauge',
        `app_uptime_seconds ${(Date.now() - startedAt) / 1000}`
    ];
    for (const [name, value] of counters) lines.push(`${name} ${value}`);
    return `${lines.join('\n')}\n`;
}

module.exports = { increment, observeRequest, prometheus };
