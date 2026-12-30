const express = require('express');
const rateLimit = require('express-rate-limit');
const { body, param, query, validationResult } = require('express-validator');
const { requireAdminAPI } = require('../middleware/auth');

const CONTACT_STATUSES = [
    'not_contacted',
    'no_response',
    'promised_to_attend',
    'excuse_travelling',
    'escalated_to_owner',
    'contacted'
];

function createAdminFollowupRouter({ pool }) {
    const router = express.Router();
    const mutationLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 30, standardHeaders: true, legacyHeaders: false });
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
                return res.status(403).json({ success: false, message: 'Owner access is required for this action.' });
            }
            next();
        } catch (error) {
            next(error);
        }
    };

    function accraDate() {
        const parts = new Intl.DateTimeFormat('en-CA', {
            timeZone: 'Africa/Accra',
            year: 'numeric',
            month: '2-digit',
            day: '2-digit'
        }).formatToParts(new Date());
        const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
        return `${values.year}-${values.month}-${values.day}`;
    }

    function weekStart(dateString) {
        const date = new Date(`${dateString}T00:00:00Z`);
        date.setUTCDate(date.getUTCDate() - ((date.getUTCDay() + 6) % 7));
        return date.toISOString().slice(0, 10);
    }

    async function resolveScope(scope, semesterId) {
        if (scope === 'trial') return { recordType: 'trial', semesterId: null, semester: null };
        if (scope !== 'semester') {
            const error = new Error('Choose Semester Attendance or Trial Attendance Records.');
            error.status = 400;
            throw error;
        }
        const result = semesterId
            ? await pool.query('SELECT id, label, status FROM semesters WHERE id = $1', [semesterId])
            : await pool.query("SELECT id, label, status FROM semesters WHERE status = 'active' LIMIT 1");
        if (!result.rowCount) return { recordType: 'semester', semesterId: null, semester: null };
        return { recordType: 'semester', semesterId: result.rows[0].id, semester: result.rows[0] };
    }

    async function loadQueue(scope, semesterId) {
        const resolved = await resolveScope(scope, semesterId);
        if (resolved.recordType === 'semester' && !resolved.semesterId) {
            return { ...resolved, members: [], kpis: { absentees_this_week: 0, contacted: 0, not_contacted: 0, due_today: 0, repeat_absentees: 0 } };
        }
        const result = await pool.query(`
            WITH services AS (
                SELECT id, event_type, event_date
                FROM events
                WHERE ($1 = 'trial' AND (record_type = 'trial' OR semester_id IS NULL))
                   OR ($1 = 'semester' AND semester_id = $2)
            ),
            member_stats AS (
                SELECT m.id, m.full_name, m.email,
                       COUNT(s.id)::int AS possible,
                       COUNT(a.id)::int AS attended,
                       COALESCE(
                           ARRAY_AGG(a.id IS NOT NULL ORDER BY s.event_date DESC, s.id DESC)
                               FILTER (WHERE s.id IS NOT NULL),
                           ARRAY[]::boolean[]
                       ) AS attendance_by_service,
                       COALESCE((
                           SELECT JSON_AGG(JSON_BUILD_OBJECT(
                               'id', missed.id, 'event_type', missed.event_type,
                               'event_date', missed.event_date
                           ) ORDER BY missed.event_date DESC, missed.id DESC)
                           FROM services missed
                           WHERE NOT EXISTS (
                               SELECT 1 FROM attendance ma
                               WHERE ma.event_id = missed.id AND ma.member_id = m.id
                           )
                       ), '[]'::json) AS missed_services
                FROM members m
                LEFT JOIN services s ON TRUE
                LEFT JOIN attendance a ON a.event_id = s.id AND a.member_id = m.id
                WHERE m.is_active = TRUE
                GROUP BY m.id
            )
            SELECT ms.*,
                   latest.status AS contact_status, latest.channel AS contact_channel,
                   latest.note AS contact_note, latest.contacted_at, latest.next_follow_up_date,
                   latest.admin_email AS contacted_by_email
            FROM member_stats ms
            LEFT JOIN LATERAL (
                SELECT fc.status, fc.channel, fc.note, fc.contacted_at, fc.next_follow_up_date,
                       a.email AS admin_email
                FROM follow_up_contacts fc
                LEFT JOIN admins a ON a.id = fc.contacted_by_admin_id
                WHERE fc.member_id = ms.id
                  AND fc.record_type = $1
                  AND fc.semester_id IS NOT DISTINCT FROM $2
                ORDER BY fc.created_at DESC, fc.id DESC
                LIMIT 1
            ) latest ON TRUE
            ORDER BY ms.full_name, ms.id
        `, [resolved.recordType, resolved.semesterId]);
        const today = accraDate();
        const monday = weekStart(today);
        const members = result.rows.map(row => {
            const missedServices = row.missed_services || [];
            let missedConsecutive = 0;
            for (const attended of row.attendance_by_service || []) {
                if (attended) break;
                missedConsecutive += 1;
            }
            const possible = Number(row.possible) || 0;
            const attended = Number(row.attended) || 0;
            return {
                ...row,
                possible,
                attended,
                attendance_rate: possible ? attended / possible : 0,
                missed_services: missedServices,
                missed_consecutive: missedConsecutive,
                missed_this_week: missedServices.some(service => String(service.event_date).slice(0, 10) >= monday),
                contacted: Boolean(row.contacted_at) && row.contact_status !== 'not_contacted'
            };
        }).filter(member => member.possible > member.attended);
        return {
            ...resolved,
            members,
            kpis: {
                absentees_this_week: members.filter(member => member.missed_this_week).length,
                contacted: members.filter(member => member.contacted).length,
                not_contacted: members.filter(member => !member.contacted).length,
                due_today: members.filter(member => member.next_follow_up_date && String(member.next_follow_up_date).slice(0, 10) <= today).length,
                repeat_absentees: members.filter(member => member.missed_consecutive >= 3).length
            }
        };
    }

    router.use(requireAdminAPI);

    router.get('/queues', [
        query('scope').optional().isIn(['semester', 'trial']),
        query('semester_id').optional().isInt({ min: 1 }),
        query('filter').optional().isIn(['all', 'missed_1', 'missed_2plus', 'missed_3plus', 'missed_week', 'under_50', ...CONTACT_STATUSES]),
        query('page').optional().isInt({ min: 1 }),
        query('per_page').optional().isInt({ min: 1, max: 100 })
    ], validate, async (req, res, next) => {
        try {
            const queue = await loadQueue(req.query.scope || 'semester', req.query.semester_id);
            const filter = req.query.filter || 'all';
            const filtered = queue.members.filter(member => {
                if (filter === 'missed_1') return member.missed_consecutive === 1;
                if (filter === 'missed_2plus') return member.missed_consecutive >= 2;
                if (filter === 'missed_3plus') return member.missed_consecutive >= 3;
                if (filter === 'missed_week') return member.missed_this_week;
                if (filter === 'under_50') return member.attendance_rate < 0.5;
                if (filter === 'not_contacted') return !member.contacted;
                if (CONTACT_STATUSES.includes(filter)) return member.contact_status === filter;
                return true;
            }).sort((a, b) => a.attendance_rate - b.attendance_rate || b.missed_consecutive - a.missed_consecutive);
            const page = Number(req.query.page) || 1;
            const perPage = Number(req.query.per_page) || 50;
            res.json({
                success: true,
                scope: queue.recordType,
                semester: queue.semester,
                message: queue.recordType === 'semester' && !queue.semesterId ? 'No active semester. Choose Trial Attendance Records or select an existing semester.' : null,
                kpis: queue.kpis,
                total: filtered.length,
                page,
                per_page: perPage,
                members: filtered.slice((page - 1) * perPage, page * perPage)
            });
        } catch (error) {
            if (error.status) return res.status(error.status).json({ success: false, message: error.message });
            next(error);
        }
    });

    router.get('/templates', async (req, res, next) => {
        try {
            const result = await pool.query(
                'SELECT id, name, body, is_active FROM follow_up_templates WHERE is_active = TRUE ORDER BY name, id'
            );
            res.json({ success: true, templates: result.rows });
        } catch (error) {
            next(error);
        }
    });

    router.post('/templates', mutationLimiter, [
        body('name').trim().isLength({ min: 1, max: 120 }),
        body('body').trim().isLength({ min: 1, max: 5000 })
    ], validate, async (req, res, next) => {
        try {
            const result = await pool.query(`
                INSERT INTO follow_up_templates (name, body, created_by_admin_id)
                VALUES ($1, $2, $3) RETURNING id, name, body, is_active
            `, [req.body.name, req.body.body, req.session.adminId]);
            await pool.query(
                'INSERT INTO audit_logs (action_type, details, actor_admin_id) VALUES ($1, $2, $3)',
                ['FOLLOWUP_TEMPLATE_CREATED', `Created follow-up template ${result.rows[0].name} (ID ${result.rows[0].id}).`, req.session.adminId]
            );
            res.status(201).json({ success: true, template: result.rows[0] });
        } catch (error) {
            next(error);
        }
    });

    router.patch('/templates/:id', mutationLimiter, [
        param('id').isInt({ min: 1 }),
        body('name').optional().trim().isLength({ min: 1, max: 120 }),
        body('body').optional().trim().isLength({ min: 1, max: 5000 }),
        body('is_active').optional().isBoolean()
    ], validate, async (req, res, next) => {
        if (req.body.name === undefined && req.body.body === undefined && req.body.is_active === undefined) {
            return res.status(400).json({ success: false, message: 'Provide a template field to update.' });
        }
        try {
            const result = await pool.query(`
                UPDATE follow_up_templates
                SET name = COALESCE($1, name),
                    body = COALESCE($2, body),
                    is_active = COALESCE($3, is_active),
                    updated_at = CURRENT_TIMESTAMP
                WHERE id = $4
                RETURNING id, name, body, is_active
            `, [req.body.name || null, req.body.body || null,
                req.body.is_active === undefined ? null : req.body.is_active, req.params.id]);
            if (!result.rowCount) return res.status(404).json({ success: false, message: 'Template not found.' });
            await pool.query(
                'INSERT INTO audit_logs (action_type, details, actor_admin_id) VALUES ($1, $2, $3)',
                ['FOLLOWUP_TEMPLATE_UPDATED', `Updated follow-up template ${result.rows[0].name} (ID ${result.rows[0].id}).`, req.session.adminId]
            );
            res.json({ success: true, template: result.rows[0] });
        } catch (error) {
            next(error);
        }
    });

    router.delete('/templates/:id', mutationLimiter, [
        param('id').isInt({ min: 1 })
    ], validate, async (req, res, next) => {
        try {
            const result = await pool.query(`
                UPDATE follow_up_templates
                SET is_active = FALSE, updated_at = CURRENT_TIMESTAMP
                WHERE id = $1 AND is_active = TRUE
                RETURNING id, name
            `, [req.params.id]);
            if (!result.rowCount) return res.status(404).json({ success: false, message: 'Active template not found.' });
            await pool.query(
                'INSERT INTO audit_logs (action_type, details, actor_admin_id) VALUES ($1, $2, $3)',
                ['FOLLOWUP_TEMPLATE_DEACTIVATED', `Deactivated follow-up template ${result.rows[0].name} (ID ${result.rows[0].id}).`, req.session.adminId]
            );
            res.json({ success: true });
        } catch (error) {
            next(error);
        }
    });

    router.post('/bulk', mutationLimiter, [
        body('action').isIn(['remind', 'mark_contacted', 'add_note']),
        body('member_ids').isArray({ min: 1, max: 200 }),
        body('member_ids.*').isInt({ min: 1 }),
        body('scope').isIn(['semester', 'trial']),
        body('semester_id').optional().isInt({ min: 1 }),
        body('title').optional().trim().isLength({ min: 1, max: 160 }),
        body('body').optional().trim().isLength({ min: 1, max: 5000 }),
        body('template_body').optional().trim().isLength({ min: 1, max: 5000 }),
        body('note').optional().trim().isLength({ max: 2000 })
    ], validate, async (req, res, next) => {
        const ids = [...new Set(req.body.member_ids.map(Number))];
        if (req.body.action === 'remind' && (!req.body.title?.trim() || !(req.body.template_body || req.body.body)?.trim())) {
            return res.status(400).json({ success: false, message: 'A reminder title and message are required.' });
        }
        if (req.body.action === 'add_note' && !req.body.note?.trim()) {
            return res.status(400).json({ success: false, message: 'Enter a note before adding it.' });
        }
        const client = await pool.connect();
        try {
            const scope = await resolveScope(req.body.scope, req.body.semester_id);
            if (scope.recordType === 'semester' && !scope.semesterId) {
                return res.status(409).json({ success: false, message: 'No active or selected semester is available.' });
            }
            const queue = await loadQueue(req.body.scope, req.body.semester_id);
            const eligibleIds = new Set(queue.members.map(member => Number(member.id)));
            if (ids.some(id => !eligibleIds.has(id))) {
                return res.status(400).json({ success: false, message: 'Selected members must be active absentees in the chosen attendance scope.' });
            }
            await client.query('BEGIN');
            if (req.body.action === 'remind') {
                const personalized = new Map(queue.members.map(member => [Number(member.id), member]));
                const template = String(req.body.template_body || req.body.body || '').trim();
                if (!template) {
                    await client.query('ROLLBACK');
                    return res.status(400).json({ success: false, message: 'Enter an editable reminder message.' });
                }
                let notificationCount = 0;
                for (const memberId of ids) {
                    const member = personalized.get(memberId);
                    const title = req.body.title.trim().replaceAll('{{name}}', member.full_name);
                    const message = template
                        .replaceAll('{{name}}', member.full_name)
                        .replaceAll('{{missed}}', String(member.missed_services.length))
                        .replaceAll('{{total}}', String(member.possible));
                    const notification = await client.query(`
                        INSERT INTO notifications (title, body, audience, created_by_admin_id)
                        VALUES ($1, $2, 'selected', $3)
                        RETURNING id
                    `, [title, message, req.session.adminId]);
                    await client.query(
                        'INSERT INTO notification_recipients (notification_id, member_id) VALUES ($1, $2)',
                        [notification.rows[0].id, memberId]
                    );
                    notificationCount += 1;
                }
                await client.query(
                    'INSERT INTO audit_logs (action_type, details, actor_admin_id) VALUES ($1, $2, $3)',
                    ['FOLLOWUP_BULK_REMINDER_SENT', `Sent ${notificationCount} personalized in-app reminder(s) to selected members.`, req.session.adminId]
                );
                await client.query('COMMIT');
                return res.status(201).json({ success: true, notification_count: notificationCount, recipient_count: ids.length });
            }
            for (const memberId of ids) {
                const last = await client.query(`
                    SELECT status FROM follow_up_contacts
                    WHERE member_id = $1 AND record_type = $2 AND semester_id IS NOT DISTINCT FROM $3
                    ORDER BY created_at DESC, id DESC LIMIT 1
                `, [memberId, scope.recordType, scope.semesterId]);
                const status = req.body.action === 'mark_contacted' ? 'contacted' : (last.rows[0]?.status || 'not_contacted');
                const channel = req.body.action === 'mark_contacted' ? 'in_app' : 'other';
                await client.query(`
                    INSERT INTO follow_up_contacts (
                        member_id, record_type, semester_id, status, channel, note,
                        contacted_by_admin_id, contacted_at
                    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
                `, [
                    memberId, scope.recordType, scope.semesterId, status, channel,
                    req.body.action === 'add_note' ? req.body.note.trim() : '',
                    req.session.adminId, req.body.action === 'mark_contacted' ? new Date() : null
                ]);
                await client.query(
                    'INSERT INTO audit_logs (action_type, details, actor_admin_id) VALUES ($1, $2, $3)',
                    [req.body.action === 'mark_contacted' ? 'FOLLOWUP_CONTACT_RECORDED' : 'FOLLOWUP_NOTE_ADDED',
                        `${req.body.action} for member ${memberId}; scope=${scope.recordType}; semester=${scope.semesterId || 'none'}.`,
                        req.session.adminId]
                );
            }
            await client.query('COMMIT');
            res.json({ success: true, updated_count: ids.length });
        } catch (error) {
            await client.query('ROLLBACK').catch(() => {});
            next(error);
        } finally {
            client.release();
        }
    });

    router.post('/members/:id/contact', mutationLimiter, [
        param('id').isInt({ min: 1 }),
        body('scope').isIn(['semester', 'trial']),
        body('semester_id').optional().isInt({ min: 1 }),
        body('status').isIn(CONTACT_STATUSES),
        body('channel').optional().isIn(['in_app', 'email', 'phone', 'in_person', 'other']),
        body('note').optional().trim().isLength({ max: 2000 }),
        body('next_follow_up_date').optional({ values: 'null' }).isISO8601({ strict: true })
    ], validate, async (req, res, next) => {
        try {
            const scope = await resolveScope(req.body.scope, req.body.semester_id);
            if (scope.recordType === 'semester' && !scope.semesterId) {
                return res.status(409).json({ success: false, message: 'No active or selected semester is available.' });
            }
            const result = await pool.query(`
                INSERT INTO follow_up_contacts (
                    member_id, record_type, semester_id, status, channel, note,
                    contacted_by_admin_id, contacted_at, next_follow_up_date
                )
                SELECT id, $2, $3, $4, $5, $6, $7, CURRENT_TIMESTAMP, $8::date
                FROM members WHERE id = $1 AND is_active = TRUE
                RETURNING *
            `, [
                req.params.id, scope.recordType, scope.semesterId, req.body.status,
                req.body.channel || 'other', req.body.note || '', req.session.adminId,
                req.body.next_follow_up_date || null
            ]);
            if (!result.rowCount) return res.status(404).json({ success: false, message: 'Active member not found.' });
            await pool.query(
                'INSERT INTO audit_logs (action_type, details, actor_admin_id) VALUES ($1, $2, $3)',
                ['FOLLOWUP_CONTACT_UPDATED', `Updated member ${req.params.id}; status=${req.body.status}; scope=${scope.recordType}.`, req.session.adminId]
            );
            res.status(201).json({ success: true, contact: result.rows[0] });
        } catch (error) {
            if (error.status) return res.status(error.status).json({ success: false, message: error.message });
            next(error);
        }
    });

    router.get('/members/:id', [
        param('id').isInt({ min: 1 }),
        query('scope').optional().isIn(['semester', 'trial']),
        query('semester_id').optional().isInt({ min: 1 })
    ], validate, async (req, res, next) => {
        try {
            const queue = await loadQueue(req.query.scope || 'semester', req.query.semester_id);
            const member = queue.members.find(item => Number(item.id) === Number(req.params.id));
            if (!member) return res.status(404).json({ success: false, message: 'Member is not an active absentee in this attendance scope.' });
            const contacts = await pool.query(`
                SELECT fc.*, a.email AS admin_email
                FROM follow_up_contacts fc
                LEFT JOIN admins a ON a.id = fc.contacted_by_admin_id
                WHERE fc.member_id = $1 AND fc.record_type = $2 AND fc.semester_id IS NOT DISTINCT FROM $3
                ORDER BY fc.created_at DESC, fc.id DESC
            `, [req.params.id, queue.recordType, queue.semesterId]);
            res.json({ success: true, member, contacts: contacts.rows });
        } catch (error) {
            if (error.status) return res.status(error.status).json({ success: false, message: error.message });
            next(error);
        }
    });

    router.get('/activity', ownerOnly, async (req, res, next) => {
        try {
            const result = await pool.query(`
                SELECT a.id, a.email AS admin_email,
                       COUNT(fc.id)::int AS contact_count,
                       COUNT(fc.id) FILTER (WHERE (fc.contacted_at AT TIME ZONE 'Africa/Accra')::date = (CURRENT_TIMESTAMP AT TIME ZONE 'Africa/Accra')::date)::int AS contacted_today,
                       MAX(fc.contacted_at) AS most_recent_contact
                FROM admins a
                LEFT JOIN follow_up_contacts fc ON fc.contacted_by_admin_id = a.id
                WHERE a.is_active = TRUE
                GROUP BY a.id, a.email
                ORDER BY contact_count DESC, a.email
            `);
            res.json({ success: true, activity: result.rows });
        } catch (error) {
            next(error);
        }
    });

    return router;
}

module.exports = { createAdminFollowupRouter };
