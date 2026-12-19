function requireAdminAPI(req, res, next) {
    if (req.session?.isAdmin) return next();
    res.status(403).json({ success: false, message: 'Admin access required.' });
}

function requireMemberAPI(req, res, next) {
    if (req.session?.memberId) return next();
    res.status(403).json({ success: false, message: 'Member authentication required.' });
}

function requireAdminPage(req, res, next) {
    return req.session?.isAdmin ? next() : res.redirect('/admin_login.html');
}

function requireMemberPage(req, res, next) {
    return req.session?.memberId ? next() : res.redirect('/member_login.html');
}

module.exports = { requireAdminAPI, requireMemberAPI, requireAdminPage, requireMemberPage };
