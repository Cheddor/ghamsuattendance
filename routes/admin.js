const express = require('express');
const rateLimit = require('express-rate-limit');
const bcrypt = require('bcrypt');
const { query, param, body, validationResult } = require('express-validator');
const { requireAdminAPI } = require('../middleware/auth');
const { createAdminSemesterRouter } = require('./admin-semesters');
const { createAdminFollowupRouter } = require('./admin-followup');
const { createAdminMaintenanceRouter } = require('./admin-maintenance');

function createAdminRouter({ pool }) {
    const router = express.Router();
    const repository = require('../repositories/admin-repository').createAdminRepository(pool);
    const mutationLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 30, standardHeaders: true, legacyHeaders: false });
    const notificationLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 8, standardHeaders: true, legacyHeaders: false });
    const validate = (req, res, next) => {
        const errors = validationResult(req);
        if (!errors.isEmpty()) return res.status(400).json({ success: false, message: errors.array()[0].msg });
        next();
    };
    const ownerOnly = async (req, res, next) => {
        try {
            const result = await pool.query('SELECT is_owner FROM admins WHERE id = $1 AND is_active = TRUE AND is_approved = TRUE', [req.session.adminId]);
            if (!result.rows[0]?.is_owner) return res.status(403).json({ success: false, message: 'Owner access is required for this action.' });
            next();
        } catch (error) {
            next(error);
        }
    };
    async function audit(client, action, actorId, targetId, details) {
        await client.query(
            'INSERT INTO audit_logs (action_type, details, actor_admin_id, target_admin_id) VALUES ($1, $2, $3, $4)',
            [action, details, actorId, targetId]
        );
    }
    async function selectService(client) {
        const result = await client.query(`
            SELECT id, event_type, event_date, status
            FROM events
            WHERE status = 'Active'
               OR event_date = (CURRENT_TIMESTAMP AT TIME ZONE 'Africa/Accra')::date
            ORDER BY CASE WHEN status = 'Active' THEN 0 ELSE 1 END, id DESC
            LIMIT 1
        `);
        return result.rows[0] || null;
    }
    async function notificationRecipients(client, audience, eventId) {
        if (audience === 'all') {
            return client.query('SELECT id FROM members WHERE is_active = TRUE ORDER BY id');
        }
        let selectedEventId = eventId;
        if (audience === 'active_absent') {
            const event = await selectService(client);
            if (!event) return { rows: [], eventId: null };
            selectedEventId = event.id;
        }
        if (!selectedEventId) {
            const error = new Error('Choose an event for this audience.');
            error.status = 400;
            throw error;
        }
        const event = await client.query('SELECT id FROM events WHERE id = $1', [selectedEventId]);
        if (!event.rowCount) {
            const error = new Error('The selected event was not found.');
            error.status = 404;
            throw error;
        }
        const members = await client.query(`
            SELECT m.id FROM members m
            WHERE m.is_active = TRUE
              AND NOT EXISTS (
                  SELECT 1 FROM attendance a
                  WHERE a.event_id = $1 AND a.member_id = m.id
              )
            ORDER BY m.id
        `, [selectedEventId]);
        return { ...members, eventId: selectedEventId };
    }

    router.use(requireAdminAPI);
    router.use('/semesters', createAdminSemesterRouter({ pool }));
    router.use('/followup', createAdminFollowupRouter({ pool }));
    router.use('/maintenance', createAdminMaintenanceRouter({ pool }));
    router.get('/session', async (req, res, next) => {
        try {
            const result = await pool.query('SELECT id, email, is_owner FROM admins WHERE id = $1', [req.session.adminId]);
            if (!result.rows[0]) return res.status(403).json({ success: false, message: 'Admin account is unavailable.' });
            res.json({ success: true, admin: result.rows[0] });
        } catch (error) { next(error); }
    });
    router.get('/audit-logs', [query('limit').optional().isInt({ min: 1, max: 200 }), query('offset').optional().isInt({ min: 0 })], validate, async (req, res, next) => {
        try {
            const logs = await repository.listAuditLogs(req.query);
            res.json({ success: true, logs });
        } catch (error) { next(error); }
    });
    router.get('/owner/audit-logs', ownerOnly, [
        query('limit').optional().isInt({ min: 1, max: 200 }),
        query('offset').optional().isInt({ min: 0 })
    ], validate, async (req, res, next) => {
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

    router.post('/accounts', mutationLimiter, ownerOnly, [
        body('email').trim().isEmail().withMessage('Enter a valid admin email.'),
        body('password').matches(/^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[@$!%*?&])[A-Za-z\d@$!%*?&]{8,}$/)
            .withMessage('Password must have uppercase, lowercase, number, and special character.')
    ], validate, async (req, res, next) => {
        const client = await pool.connect();
        try {
            await client.query('BEGIN');
            const result = await client.query(
                'INSERT INTO admins (email, password, is_active, is_approved, is_owner) VALUES (LOWER($1), $2, FALSE, FALSE, FALSE) RETURNING id, email, is_active, is_approved, is_owner, created_at, updated_at',
                [req.body.email, await bcrypt.hash(req.body.password, 12)]
            );
            await audit(client, 'ADMIN_CREATED_PENDING', req.session.adminId, result.rows[0].id, `Created pending admin ${result.rows[0].email}`);
            await client.query('COMMIT');
            res.status(201).json({ success: true, account: result.rows[0] });
        } catch (error) {
            await client.query('ROLLBACK').catch(() => {});
            if (error.code === '23505') return res.status(409).json({ success: false, message: 'An admin with this email already exists.' });
            next(error);
        } finally { client.release(); }
    });

    router.patch('/accounts/:id/status', mutationLimiter, ownerOnly, [
        param('id').isInt({ min: 1 }),
        body('is_active').optional().isBoolean(),
        body('is_approved').optional().isBoolean()
    ], validate, async (req, res, next) => {
        if (req.body.is_active === undefined && req.body.is_approved === undefined) {
            return res.status(400).json({ success: false, message: 'Choose approval or account status to update.' });
        }
        const client = await pool.connect();
        try {
            await client.query('BEGIN');
            const target = await client.query('SELECT id, email, is_owner, is_active, is_approved FROM admins WHERE id = $1 FOR UPDATE', [req.params.id]);
            if (!target.rowCount) {
                await client.query('ROLLBACK');
                return res.status(404).json({ success: false, message: 'Admin account not found.' });
            }
            if (target.rows[0].is_owner) {
                await client.query('ROLLBACK');
                return res.status(409).json({ success: false, message: 'The Owner account cannot be suspended or changed here.' });
            }
            const active = req.body.is_active === undefined ? target.rows[0].is_active : req.body.is_active;
            const approved = req.body.is_approved === undefined ? target.rows[0].is_approved : req.body.is_approved;
            const updated = await client.query(
                'UPDATE admins SET is_active = $1, is_approved = $2, updated_at = CURRENT_TIMESTAMP WHERE id = $3 RETURNING id, email, is_active, is_approved, is_owner, created_at, updated_at',
                [active, approved, req.params.id]
            );
            const action = req.body.is_approved !== undefined ? 'ADMIN_APPROVAL_CHANGED' : 'ADMIN_ACCOUNT_STATUS_CHANGED';
            await audit(client, action, req.session.adminId, updated.rows[0].id,
                `${updated.rows[0].email}: approved=${approved}, active=${active}`);
            if (!active || !approved) {
                await client.query("DELETE FROM session WHERE sess->>'adminId' = $1", [String(updated.rows[0].id)]);
            }
            await client.query('COMMIT');
            res.json({ success: true, account: updated.rows[0] });
        } catch (error) {
            await client.query('ROLLBACK').catch(() => {});
            next(error);
        } finally { client.release(); }
    });

    router.patch('/accounts/:id/role', mutationLimiter, ownerOnly, [
        param('id').isInt({ min: 1 }),
        body('is_owner').isBoolean()
    ], validate, async (req, res, next) => {
        const client = await pool.connect();
        try {
            await client.query('BEGIN');
            const target = await client.query('SELECT id, email, is_owner FROM admins WHERE id = $1 FOR UPDATE', [req.params.id]);
            if (!target.rowCount) {
                await client.query('ROLLBACK');
                return res.status(404).json({ success: false, message: 'Admin account not found.' });
            }
            if (target.rows[0].is_owner && !req.body.is_owner) {
                const owners = await client.query('SELECT COUNT(*)::int AS total FROM admins WHERE is_owner = TRUE');
                if (owners.rows[0].total <= 1) {
                    await client.query('ROLLBACK');
                    return res.status(409).json({ success: false, message: 'The last Owner cannot be demoted.' });
                }
            }
            if (target.rows[0].is_owner && req.body.is_owner === false) {
                await client.query('ROLLBACK');
                return res.status(409).json({ success: false, message: 'An Owner cannot be demoted.' });
            }
            if (target.rows[0].is_owner) {
                await client.query('ROLLBACK');
                return res.status(409).json({ success: false, message: 'Owner role is already assigned.' });
            }
            await client.query('UPDATE admins SET is_owner = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2', [req.body.is_owner, req.params.id]);
            await audit(client, req.body.is_owner ? 'ADMIN_PROMOTED_OWNER' : 'ADMIN_DEMOTED_ADMIN', req.session.adminId, req.params.id,
                `${target.rows[0].email}: is_owner=${req.body.is_owner}`);
            await client.query('COMMIT');
            res.json({ success: true, is_owner: req.body.is_owner });
        } catch (error) {
            await client.query('ROLLBACK').catch(() => {});
            next(error);
        } finally { client.release(); }
    });

    router.delete('/accounts/:id', mutationLimiter, ownerOnly, [param('id').isInt({ min: 1 })], validate, async (req, res, next) => {
        const client = await pool.connect();
        try {
            await client.query('BEGIN');
            const target = await client.query('SELECT id, email, is_owner FROM admins WHERE id = $1 FOR UPDATE', [req.params.id]);
            if (!target.rowCount) {
                await client.query('ROLLBACK');
                return res.status(404).json({ success: false, message: 'Admin account not found.' });
            }
            if (target.rows[0].is_owner) {
                await client.query('ROLLBACK');
                return res.status(409).json({ success: false, message: 'An Owner account cannot be removed.' });
            }
            await client.query("DELETE FROM session WHERE sess->>'adminId' = $1", [String(target.rows[0].id)]);
            await client.query('DELETE FROM admins WHERE id = $1', [req.params.id]);
            await audit(client, 'ADMIN_REMOVED', req.session.adminId, target.rows[0].id, `Removed admin ${target.rows[0].email}`);
            await client.query('COMMIT');
            res.json({ success: true });
        } catch (error) {
            await client.query('ROLLBACK').catch(() => {});
            next(error);
        } finally { client.release(); }
    });

    router.get('/active-service/checkins', async (req, res, next) => {
        try {
            const event = await selectService(pool);
            if (!event) return res.json({ success: true, event: null, total: 0, checkins: [] });
            const result = await pool.query(`
                SELECT m.full_name, m.email, a.check_in_time, a.method,
                       actor.email AS manual_actor_email
                FROM attendance a
                JOIN members m ON m.id = a.member_id
                LEFT JOIN admins actor ON actor.id = a.manual_actor_id
                WHERE a.event_id = $1
                ORDER BY a.check_in_time DESC, a.id DESC
            `, [event.id]);
            res.json({ success: true, event, total: result.rowCount, checkins: result.rows });
        } catch (error) { next(error); }
    });

    router.get('/notifications/audience-count', [
        query('audience').isIn(['all', 'active_absent', 'event_absent']),
        query('event_id').optional().isInt({ min: 1 })
    ], validate, async (req, res, next) => {
        try {
            if (req.query.audience === 'event_absent' && !req.query.event_id) {
                return res.status(400).json({ success: false, message: 'Choose an event to count absent members.' });
            }
            const client = await pool.connect();
            try {
                const recipients = await notificationRecipients(client, req.query.audience, req.query.event_id && Number(req.query.event_id));
                res.json({ success: true, count: recipients.rows.length, event_id: recipients.eventId || (req.query.event_id ? Number(req.query.event_id) : null) });
            } finally { client.release(); }
        } catch (error) { if (error.status) return res.status(error.status).json({ success: false, message: error.message }); next(error); }
    });

    router.post('/notifications', notificationLimiter, [
        body('title').trim().isLength({ min: 1, max: 160 }).withMessage('Title is required (160 characters maximum).'),
        body('body').trim().isLength({ min: 1, max: 5000 }).withMessage('Message is required (5000 characters maximum).'),
        body('audience').isIn(['all', 'active_absent', 'event_absent']),
        body('event_id').optional({ values: 'null' }).isInt({ min: 1 })
    ], validate, async (req, res, next) => {
        const client = await pool.connect();
        try {
            await client.query('BEGIN');
            const audience = req.body.audience;
            if (audience === 'event_absent' && !req.body.event_id) {
                await client.query('ROLLBACK');
                return res.status(400).json({ success: false, message: 'Choose an event for event absentees.' });
            }
            const recipients = await notificationRecipients(client, audience, req.body.event_id && Number(req.body.event_id));
            if (!recipients.rows.length) {
                await client.query('ROLLBACK');
                return res.status(409).json({ success: false, message: 'There are no eligible recipients for this audience.' });
            }
            const notification = await client.query(`
                INSERT INTO notifications (title, body, audience, event_id, created_by_admin_id)
                VALUES ($1, $2, $3, $4, $5) RETURNING id, title, body, audience, event_id, created_at
            `, [req.body.title.trim(), req.body.body.trim(), audience, recipients.eventId || null, req.session.adminId]);
            for (const recipient of recipients.rows) {
                await client.query('INSERT INTO notification_recipients (notification_id, member_id) VALUES ($1, $2)', [notification.rows[0].id, recipient.id]);
            }
            await audit(client, 'MEMBER_NOTIFICATION_SENT', req.session.adminId, null,
                `Notification ${notification.rows[0].id} sent to ${recipients.rows.length} members; audience=${audience}`);
            await client.query('COMMIT');
            res.status(201).json({ success: true, notification: notification.rows[0], recipient_count: recipients.rows.length });
        } catch (error) {
            await client.query('ROLLBACK').catch(() => {});
            if (error.status) return res.status(error.status).json({ success: false, message: error.message });
            next(error);
        } finally { client.release(); }
    });

    router.get('/notifications', async (req, res, next) => {
        try {
            const result = await pool.query(`
                SELECT n.id, n.title, n.body, n.audience, n.event_id, n.created_at,
                       a.email AS created_by_email, COUNT(r.member_id)::int AS recipient_count
                FROM notifications n
                LEFT JOIN admins a ON a.id = n.created_by_admin_id
                LEFT JOIN notification_recipients r ON r.notification_id = n.id
                GROUP BY n.id, a.email
                ORDER BY n.created_at DESC, n.id DESC
                LIMIT 100
            `);
            res.json({ success: true, notifications: result.rows });
        } catch (error) { next(error); }
    });
    router.get('/notifications/inbox', async (req, res, next) => {
        try {
            const result = await pool.query(`
                SELECT n.id, n.event_id, n.title, n.body, n.created_at, r.read_at,
                       e.event_type, e.event_date, n.semester_id, s.label AS semester_label,
                       s.start_date AS semester_start_date, s.end_date AS semester_end_date
                FROM admin_notification_recipients r
                JOIN admin_notifications n ON n.id = r.notification_id
                LEFT JOIN events e ON e.id = n.event_id
                LEFT JOIN semesters s ON s.id = n.semester_id
                WHERE r.admin_id = $1
                ORDER BY n.created_at DESC, n.id DESC
                LIMIT 100
            `, [req.session.adminId]);
            res.json({
                success: true,
                unread_count: result.rows.filter(item => !item.read_at).length,
                notifications: result.rows
            });
        } catch (error) { next(error); }
    });
    router.post('/notifications/inbox/:id/read', mutationLimiter, [
        param('id').isInt({ min: 1 })
    ], validate, async (req, res, next) => {
        try {
            const result = await pool.query(`
                UPDATE admin_notification_recipients
                SET read_at = COALESCE(read_at, CURRENT_TIMESTAMP)
                WHERE notification_id = $1 AND admin_id = $2
                RETURNING notification_id
            `, [req.params.id, req.session.adminId]);
            if (!result.rowCount) return res.status(404).json({ success: false, message: 'Notification not found.' });
            res.json({ success: true });
        } catch (error) { next(error); }
    });
    router.post('/notifications/inbox/read-all', mutationLimiter, async (req, res, next) => {
        try {
            await pool.query(`
                UPDATE admin_notification_recipients
                SET read_at = COALESCE(read_at, CURRENT_TIMESTAMP)
                WHERE admin_id = $1 AND read_at IS NULL
            `, [req.session.adminId]);
            res.json({ success: true });
        } catch (error) { next(error); }
    });
    return router;
}

module.exports = { createAdminRouter };
