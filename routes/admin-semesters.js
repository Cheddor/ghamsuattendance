const express = require('express');
const rateLimit = require('express-rate-limit');
const { body, param, validationResult } = require('express-validator');
const ExcelJS = require('exceljs');
const { requireAdminAPI } = require('../middleware/auth');
const { approveSemester, endSemester } = require('../services/semester-lifecycle');
const { summarizeSemester } = require('../services/semester-analytics');

function createAdminSemesterRouter({ pool }) {
    const router = express.Router();
    const mutationLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 20, standardHeaders: true, legacyHeaders: false });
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

    async function getAnalytics(client, semesterId) {
        const semesterResult = await client.query('SELECT * FROM semesters WHERE id = $1', [semesterId]);
        if (!semesterResult.rowCount) return null;
        const [serviceResult, memberResult, contactResult] = await Promise.all([
            client.query(`
                SELECT e.id, e.event_type, e.event_date, e.status,
                       COUNT(a.id)::int AS attendance,
                       (SELECT COUNT(*)::int FROM members WHERE is_active = TRUE) AS possible,
                       CASE WHEN (SELECT COUNT(*) FROM members WHERE is_active = TRUE) = 0 THEN 0
                            ELSE COUNT(a.id)::numeric / (SELECT COUNT(*) FROM members WHERE is_active = TRUE)
                       END AS attendance_rate
                FROM events e
                LEFT JOIN attendance a ON a.event_id = e.id
                WHERE e.semester_id = $1
                GROUP BY e.id
                ORDER BY e.event_date, e.id
            `, [semesterId]),
            client.query(`
                SELECT m.id, m.full_name, m.email,
                       COUNT(e.id)::int AS possible,
                       COUNT(a.id)::int AS attended,
                       COALESCE(
                           ARRAY_AGG(a.id IS NOT NULL ORDER BY e.event_date DESC, e.id DESC)
                               FILTER (WHERE e.id IS NOT NULL),
                           ARRAY[]::boolean[]
                       ) AS attendance_by_service
                FROM members m
                LEFT JOIN events e ON e.semester_id = $1
                LEFT JOIN attendance a ON a.event_id = e.id AND a.member_id = m.id
                WHERE m.is_active = TRUE
                GROUP BY m.id
                ORDER BY m.full_name, m.id
            `, [semesterId]),
            client.query(`
                SELECT fc.status, fc.channel, fc.contacted_at, fc.next_follow_up_date,
                       fc.note, fc.member_id, m.full_name, m.email AS member_email,
                       fc.contacted_by_admin_id, a.email AS admin_email
                FROM follow_up_contacts fc
                LEFT JOIN members m ON m.id = fc.member_id
                LEFT JOIN admins a ON a.id = fc.contacted_by_admin_id
                WHERE fc.record_type = 'semester' AND fc.semester_id = $1
                ORDER BY fc.created_at DESC, fc.id DESC
            `, [semesterId])
        ]);
        return summarizeSemester(semesterResult.rows[0], serviceResult.rows, memberResult.rows, contactResult.rows);
    }

    router.use(requireAdminAPI);

    router.get('/', async (req, res, next) => {
        try {
            const result = await pool.query(`
                SELECT s.*, creator.email AS created_by_email, approver.email AS approved_by_email,
                       (SELECT COUNT(*)::int FROM events e WHERE e.semester_id = s.id) AS service_count
                FROM semesters s
                LEFT JOIN admins creator ON creator.id = s.created_by_admin_id
                LEFT JOIN admins approver ON approver.id = s.approved_by_admin_id
                ORDER BY CASE s.status WHEN 'active' THEN 0 WHEN 'pending' THEN 1 ELSE 2 END,
                         s.start_date DESC, s.id DESC
            `);
            res.json({ success: true, semesters: result.rows });
        } catch (error) {
            next(error);
        }
    });

    router.post('/', mutationLimiter, [
        body('label').trim().isLength({ min: 1, max: 160 }).withMessage('Enter a semester label.'),
        body('start_date').isISO8601({ strict: true }).withMessage('Enter a valid start date.'),
        body('end_date').isISO8601({ strict: true }).withMessage('Enter a valid end date.')
    ], validate, async (req, res, next) => {
        if (req.body.start_date > req.body.end_date) {
            return res.status(400).json({ success: false, message: 'The semester end date must be on or after the start date.' });
        }
        const client = await pool.connect();
        try {
            await client.query('BEGIN');
            const result = await client.query(`
                INSERT INTO semesters (label, start_date, end_date, created_by_admin_id)
                VALUES ($1, $2::date, $3::date, $4)
                RETURNING *
            `, [req.body.label.trim(), req.body.start_date, req.body.end_date, req.session.adminId]);
            await client.query(
                'INSERT INTO audit_logs (action_type, details, actor_admin_id) VALUES ($1, $2, $3)',
                ['SEMESTER_CREATED', `Created pending semester ${result.rows[0].label} (ID ${result.rows[0].id}).`, req.session.adminId]
            );
            await client.query('COMMIT');
            res.status(201).json({ success: true, semester: result.rows[0] });
        } catch (error) {
            await client.query('ROLLBACK').catch(() => {});
            next(error);
        } finally {
            client.release();
        }
    });

    router.post('/:id/approve', mutationLimiter, ownerOnly, [
        param('id').isInt({ min: 1 })
    ], validate, async (req, res, next) => {
        const client = await pool.connect();
        try {
            await client.query('BEGIN');
            const semester = await approveSemester(client, req.params.id, req.session.adminId);
            if (!semester) {
                await client.query('ROLLBACK');
                return res.status(404).json({ success: false, message: 'Semester not found.' });
            }
            await client.query('COMMIT');
            res.json({ success: true, semester });
        } catch (error) {
            await client.query('ROLLBACK').catch(() => {});
            if (error.status) return res.status(error.status).json({ success: false, message: error.message });
            next(error);
        } finally {
            client.release();
        }
    });

    router.post('/:id/end', mutationLimiter, [
        param('id').isInt({ min: 1 }),
        body('reason').optional().trim().isLength({ max: 500 })
    ], validate, async (req, res, next) => {
        const client = await pool.connect();
        try {
            await client.query('BEGIN');
            const semester = await endSemester(client, req.params.id, req.session.adminId, {
                reason: req.body.reason || ''
            });
            if (!semester) {
                await client.query('ROLLBACK');
                return res.status(409).json({ success: false, message: 'Only an active semester can be ended.' });
            }
            await client.query('COMMIT');
            res.json({ success: true, semester });
        } catch (error) {
            await client.query('ROLLBACK').catch(() => {});
            next(error);
        } finally {
            client.release();
        }
    });

    router.get('/trial-records', async (req, res, next) => {
        try {
            const result = await pool.query(`
                SELECT e.id, e.event_type, e.event_date, e.status,
                       COUNT(a.id)::int AS attendance_count,
                       (SELECT COUNT(*)::int FROM members WHERE is_active = TRUE) AS active_members
                FROM events e
                LEFT JOIN attendance a ON a.event_id = e.id
                WHERE e.record_type = 'trial' OR e.semester_id IS NULL
                GROUP BY e.id
                ORDER BY e.event_date DESC, e.id DESC
            `);
            res.json({ success: true, record_type: 'trial', label: 'Trial Attendance Records', services: result.rows });
        } catch (error) {
            next(error);
        }
    });

    router.get('/:id/overview', [
        param('id').isInt({ min: 1 })
    ], validate, async (req, res, next) => {
        try {
            const analytics = await getAnalytics(pool, req.params.id);
            if (!analytics) return res.status(404).json({ success: false, message: 'Semester not found.' });
            res.json({ success: true, overview: analytics });
        } catch (error) {
            next(error);
        }
    });

    router.get('/:id/analytics', [
        param('id').isInt({ min: 1 })
    ], validate, async (req, res, next) => {
        try {
            const analytics = await getAnalytics(pool, req.params.id);
            if (!analytics) return res.status(404).json({ success: false, message: 'Semester not found.' });
            res.json({ success: true, analytics });
        } catch (error) {
            next(error);
        }
    });

    router.get('/:id/export.xlsx', [
        param('id').isInt({ min: 1 })
    ], validate, async (req, res, next) => {
        try {
            const analytics = await getAnalytics(pool, req.params.id);
            if (!analytics) return res.status(404).json({ success: false, message: 'Semester not found.' });
            const workbook = new ExcelJS.Workbook();
            workbook.creator = 'GHAMSU UPSA LOCAL Attendance';
            workbook.created = new Date();
            const cover = workbook.addWorksheet('Summary', { views: [{ state: 'frozen', ySplit: 1 }] });
            cover.addRows([
                ['Semester attendance summary', analytics.semester.label],
                ['Start date', String(analytics.semester.start_date).slice(0, 10)],
                ['End date', String(analytics.semester.end_date).slice(0, 10)],
                ['Status', analytics.semester.status],
                ['Total services', analytics.totals.services],
                ['Total attendance', analytics.totals.attendance],
                ['Possible attendance', analytics.totals.possible],
                ['Attendance rate', analytics.totals.attendance_rate],
                ['Members under 50%', analytics.totals.under_50_percent],
                ['Repeat absentees (3+)', analytics.totals.repeat_absentees],
                ['Top attendees', analytics.top_members.map(member => `${member.full_name} (${member.attended}/${member.possible})`).join('; ') || 'No attendance recorded'],
                ['Absentee summary', `${analytics.absentees.length} member(s) below 50%; ${analytics.totals.repeat_absentees} member(s) missed 3+ consecutive services.`],
                ['Key observations', analytics.highlights.join(' ')],
                ['Recommendations', analytics.recommendations.join(' ')]
            ]);
            cover.getColumn(1).width = 30;
            cover.getColumn(2).width = 100;
            cover.getCell('B8').numFmt = '0.0%';
            cover.getRow(1).font = { bold: true, size: 16, color: { argb: 'FFFFFFFF' } };
            cover.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF172554' } };
            cover.getColumn(1).font = { bold: true, color: { argb: 'FF1E3A8A' } };
            cover.getColumn(2).alignment = { vertical: 'top', wrapText: true };
            cover.eachRow(row => { row.height = 30; });
            cover.getRow(13).height = 90;
            cover.getRow(14).height = 60;

            addTable(workbook, 'Services', ['Date', 'Service', 'Status', 'Attendance', 'Possible', 'Rate'],
                analytics.services.map(service => [
                    String(service.event_date).slice(0, 10), service.event_type, service.status,
                    service.attendance, service.possible, service.attendance_rate
                ]), [16, 30, 16, 16, 16, 14], 6);
            addTable(workbook, 'Member Attendance', ['Member', 'Email', 'Attended', 'Possible', 'Rate', 'Longest streak'],
                analytics.members.map(member => [
                    member.full_name, member.email, member.attended, member.possible,
                    member.attendance_rate, member.longest_streak
                ]), [30, 36, 14, 14, 14, 16], 5);
            addTable(workbook, 'Absentees', ['Member', 'Email', 'Attended', 'Possible', 'Rate', 'Consecutive missed'],
                analytics.absentees.map(member => [
                    member.full_name, member.email, member.attended, member.possible,
                    member.attendance_rate, member.missed_consecutive
                ]), [30, 36, 14, 14, 14, 20], 5);
            addTable(workbook, 'Follow-up Summary', ['Status', 'Count'],
                Object.entries(analytics.contacts_by_status).map(([status, count]) => [status, count]),
                [30, 16], null);
            addTable(workbook, 'Follow-up Detail',
                ['Member', 'Email', 'Status', 'Channel', 'Contacted at', 'Admin', 'Next follow-up', 'Note'],
                analytics.contacts.map(contact => [
                    contact.full_name || 'Member unavailable', contact.member_email || '',
                    contact.status, contact.channel, contact.contacted_at || '',
                    contact.admin_email || '', contact.next_follow_up_date || '', contact.note || ''
                ]), [28, 34, 24, 16, 24, 34, 18, 60], null);
            await pool.query(
                'INSERT INTO audit_logs (action_type, details, actor_admin_id) VALUES ($1, $2, $3)',
                ['SEMESTER_EXPORT_DOWNLOADED', `Downloaded workbook for ${analytics.semester.label} (ID ${analytics.semester.id}).`, req.session.adminId]
            );
            const safeLabel = analytics.semester.label.replace(/[^A-Za-z0-9_-]+/g, '_');
            res.attachment(`${safeLabel}_attendance.xlsx`);
            await workbook.xlsx.write(res);
            res.end();
        } catch (error) {
            next(error);
        }
    });

    return router;
}

function addTable(workbook, name, headers, rows, widths, percentColumn) {
    const sheet = workbook.addWorksheet(name, { views: [{ state: 'frozen', ySplit: 1 }] });
    sheet.addRow(headers);
    rows.forEach(row => sheet.addRow(row));
    sheet.autoFilter = { from: 'A1', to: `${String.fromCharCode(64 + headers.length)}1` };
    widths.forEach((width, index) => { sheet.getColumn(index + 1).width = width; });
    sheet.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
    sheet.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1E3A8A' } };
    sheet.getRow(1).alignment = { vertical: 'middle', wrapText: true };
    sheet.eachRow(row => {
        row.eachCell(cell => { cell.alignment = { vertical: 'top', wrapText: true }; });
    });
    if (percentColumn) sheet.getColumn(percentColumn).numFmt = '0.0%';
}

module.exports = { createAdminSemesterRouter };
