const express = require('express');
const { query, param, body, validationResult } = require('express-validator');
const { requireAdminAPI } = require('../middleware/auth');

function createAdminRouter({ pool, logAudit }) {
    const router = express.Router();
    const repository = require('../repositories/admin-repository').createAdminRepository(pool);
    const validate = (req, res, next) => {
        const errors = validationResult(req);
        if (!errors.isEmpty()) return res.status(400).json({ success: false, message: errors.array()[0].msg });
        next();
    };

    router.use(requireAdminAPI);
    router.get('/audit-logs', [query('limit').optional().isInt({ min: 1, max: 200 }), query('offset').optional().isInt({ min: 0 })], validate, async (req, res, next) => {
        try {
            const logs = await repository.listAuditLogs(req.query);
            res.json({ success: true, logs });
        } catch (error) { next(error); }
    });

    router.get('/accounts', async (req, res, next) => {
        try {
            const accounts = await repository.listAccounts();
            res.json({ success: true, accounts });
        } catch (error) { next(error); }
    });

    router.patch('/accounts/:id/status', [param('id').isInt({ min: 1 }), body('is_active').isBoolean()], validate, async (req, res, next) => {
        try {
            const account = await repository.setAccountStatus(Number(req.params.id), req.body.is_active);
            if (!account) return res.status(404).json({ success: false, message: 'Admin account not found.' });
            await logAudit('ADMIN_ACCOUNT_STATUS_CHANGED', `${account.email}: ${account.is_active ? 'enabled' : 'disabled'}`);
            res.json({ success: true, account });
        } catch (error) { next(error); }
    });

    return router;
}

module.exports = { createAdminRouter };
