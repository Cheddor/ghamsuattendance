const crypto = require('node:crypto');

const COOKIE_NAME = 'ghamsu_csrf';
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

function getCookie(request, name) {
    const cookies = request.headers.cookie || '';
    const entry = cookies.split(';').map(value => value.trim()).find(value => value.startsWith(`${name}=`));
    return entry ? decodeURIComponent(entry.slice(name.length + 1)) : null;
}

function csrfProtection(req, res, next) {
    if (!req.session.csrfToken) req.session.csrfToken = crypto.randomBytes(32).toString('hex');
    const token = req.session.csrfToken;
    const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
    res.append('Set-Cookie', `${COOKIE_NAME}=${encodeURIComponent(token)}; Path=/; SameSite=Lax${secure}`);

    if (SAFE_METHODS.has(req.method) || req.path === '/health') return next();

    const supplied = req.get('x-csrf-token');
    const suppliedBytes = Buffer.from(supplied || '');
    const tokenBytes = Buffer.from(token);
    if (suppliedBytes.length !== tokenBytes.length || !crypto.timingSafeEqual(suppliedBytes, tokenBytes)) {
        return res.status(403).json({ success: false, message: 'Invalid or missing CSRF token.' });
    }
    next();
}

module.exports = csrfProtection;
