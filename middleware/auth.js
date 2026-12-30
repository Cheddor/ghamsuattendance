const pool = require('../config/db');

async function invalidate(req, res, status, message) {
    if (req.session) {
        await new Promise(resolve => req.session.destroy(() => resolve()));
        res.clearCookie('ghamsu_sid');
    }
    return res.status(status).json({ success: false, message });
}

function requireAdminAPI(req, res, next) {
    if (!req.session?.isAdmin || !req.session.adminId) {
        return res.status(403).json({ success: false, message: 'Admin access required.' });
    }
    pool.query('SELECT is_active, is_approved FROM admins WHERE id = $1', [req.session.adminId])
        .then(result => {
            if (!result.rows[0]?.is_active || !result.rows[0]?.is_approved) {
                return invalidate(req, res, 403, 'Admin access is suspended or not approved.');
            }
            return next();
        })
        .catch(next);
}

function requireMemberAPI(req, res, next) {
    if (!req.session?.memberId) return res.status(403).json({ success: false, message: 'Member authentication required.' });
    pool.query('SELECT is_active FROM members WHERE id = $1', [req.session.memberId])
        .then(result => {
            if (!result.rows[0]?.is_active) return invalidate(req, res, 403, 'Member account is disabled.');
            return next();
        })
        .catch(next);
}

function requireAdminPage(req, res, next) {
    if (!req.session?.isAdmin || !req.session.adminId) return res.redirect('/admin_login.html');
    pool.query('SELECT is_active, is_approved FROM admins WHERE id = $1', [req.session.adminId])
        .then(result => {
            if (!result.rows[0]?.is_active || !result.rows[0]?.is_approved) {
                return invalidate(req, res, 403, 'Admin access is suspended or not approved.');
            }
            return next();
        })
        .catch(next);
}

function requireMemberPage(req, res, next) {
    if (!req.session?.memberId) return res.redirect('/member_login.html');
    pool.query('SELECT is_active FROM members WHERE id = $1', [req.session.memberId])
        .then(result => result.rows[0]?.is_active ? next() : res.redirect('/member_login.html'))
        .catch(next);
}

module.exports = { requireAdminAPI, requireMemberAPI, requireAdminPage, requireMemberPage };
