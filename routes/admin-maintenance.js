const express = require('express');
const rateLimit = require('express-rate-limit');
const { body, validationResult } = require('express-validator');
const { requireAdminAPI } = require('../middleware/auth');

function createAdminMaintenanceRouter({ pool }) {
    const router = express.Router();
    const mutationLimiter = rateLimit({ windowMs: 60 * 60 * 1000, limit: 3, standardHeaders: true, legacyHeaders: false });
    const validate = (req, res, next) => {
        const errors = validationResult(req);
        if (!errors.isEmpty()) return res.status(400).json({ success: false, message: errors.array()[0].msg });
        next();
    };
    const ownerOnly = async (req, res, next) => {
        try {
            const result = await pool.query(
                'SELECT is_owner FROM admins WHERE id = $1 AND is_active = TRUE AND is_approved = TRUE',
                [req.session.adminId]
            );
            if (!result.rows[0]?.is_owner) {
                return res.status(403).json({ success: false, message: 'Owner access is required for cleanup.' });
            }
            next();
        } catch (error) {
            next(error);
        }
    };

    async function candidates(client, lock = false) {
        const result = await client.query(`
            SELECT id, full_name, email, created_at
            FROM members
            WHERE LOWER(email) <> 'raymondcheddor@gmail.com'
              AND LOWER(full_name) NOT LIKE 'raymond kwaku%'
              AND (
                    LOWER(email) ~ '^(manual|member|absentee|seed|integration|test)-.*@example[.]test$'
                    OR LOWER(full_name) LIKE '%manual check-in member%'
                  )
            ORDER BY id
            ${lock ? 'FOR UPDATE' : ''}
        `);
        return result.rows;
    }

    router.use(requireAdminAPI);

    router.get('/cleanup/preview', ownerOnly, async (req, res, next) => {
        try {
            const matches = await candidates(pool);
            res.json({
                success: true,
                dry_run: true,
                candidate_count: matches.length,
                candidate_ids: matches.map(member => member.id),
                members: matches,
                confirmation_phrase: 'DELETE TEST ACCOUNTS'
            });
        } catch (error) {
            next(error);
        }
    });

    router.post('/cleanup/apply', ownerOnly, mutationLimiter, [
        body('candidate_ids').isArray({ min: 1, max: 500 }),
        body('candidate_ids.*').isInt({ min: 1 }),
        body('confirm_count').isInt({ min: 1, max: 500 }),
        body('confirmation').equals('DELETE TEST ACCOUNTS')
    ], validate, async (req, res, next) => {
        const client = await pool.connect();
        try {
            await client.query('BEGIN');
            const matches = await candidates(client, true);
            const expected = matches.map(member => Number(member.id)).sort((a, b) => a - b);
            const supplied = [...new Set(req.body.candidate_ids.map(Number))].sort((a, b) => a - b);
            if (
                Number(req.body.confirm_count) !== expected.length
                || supplied.length !== expected.length
                || supplied.some((id, index) => id !== expected[index])
            ) {
                await client.query('ROLLBACK');
                return res.status(409).json({
                    success: false,
                    message: 'The candidate set changed or confirmation did not match. Run a fresh dry-run before applying cleanup.'
                });
            }
            const attendance = await client.query(
                'DELETE FROM attendance WHERE member_id = ANY($1::bigint[]) RETURNING id',
                [expected]
            );
            await client.query(
                "DELETE FROM session WHERE sess->>'memberId' = ANY($1::text[])",
                [expected.map(String)]
            );
            const deleted = await client.query(
                'DELETE FROM members WHERE id = ANY($1::bigint[]) RETURNING id',
                [expected]
            );
            await client.query(
                'INSERT INTO audit_logs (action_type, details, actor_admin_id) VALUES ($1, $2, $3)',
                [
                    'TEST_MEMBER_CLEANUP',
                    `Removed ${deleted.rowCount} confirmed test member(s), ${attendance.rowCount} dependent attendance row(s); member IDs=${expected.join(',')}.`,
                    req.session.adminId
                ]
            );
            await client.query('COMMIT');
            res.json({
                success: true,
                deleted_members: deleted.rowCount,
                deleted_attendance_rows: attendance.rowCount
            });
        } catch (error) {
            await client.query('ROLLBACK').catch(() => {});
            next(error);
        } finally {
            client.release();
        }
    });

    return router;
}

module.exports = { createAdminMaintenanceRouter };
