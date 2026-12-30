require('dotenv').config();
const express = require('express');
const fs = require('fs');
const session = require('express-session');
const pgSession = require('connect-pg-simple')(session);
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const cors = require('cors');
const path = require('path');
const bcrypt = require('bcrypt');
const crypto = require('crypto');
const QRCode = require('qrcode');
const { body, param, validationResult } = require('express-validator');
const pool = require('./config/db');
const csrfProtection = require('./middleware/csrf');
const { requireAdminAPI, requireMemberAPI, requireAdminPage, requireMemberPage } = require('./middleware/auth');
const requestLogging = require('./middleware/request-logging');
const logger = require('./services/logger');
const { reportError } = require('./services/error-monitoring');
const { createAdminRouter } = require('./routes/admin');
const metrics = require('./services/metrics');
const { createAttendanceService } = require('./services/attendance-service');
const { createServiceQrToken, verifyServiceQrToken } = require('./services/service-qr');
const { endExpiredSemesters } = require('./services/semester-lifecycle');

function inlineScriptHashes() {
    const publicDir = path.join(__dirname, 'public');
    return fs.readdirSync(publicDir)
        .filter(file => file.endsWith('.html'))
        .flatMap(file => {
            const html = fs.readFileSync(path.join(publicDir, file), 'utf8');
            return [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)]
                .map(match => `'sha256-${crypto.createHash('sha256').update(match[1]).digest('base64')}'`);
        });
}

// =========================================================================
// 1. FAIL-FAST ENVIRONMENT VALIDATION
// =========================================================================
const isProduction = process.env.NODE_ENV === 'production';
const databaseEnvIsComplete = Boolean(process.env.DATABASE_URL)
    || ['DB_USER', 'DB_HOST', 'DB_NAME', 'DB_PASSWORD', 'DB_PORT'].every(key => process.env[key]);
const requiredEnv = ['SESSION_SECRET', 'ADMIN_PASSWORD', 'ADMIN_EMAIL', 'QR_SECRET'];
const missingEnv = requiredEnv.filter(key => !process.env[key]);
if (isProduction) {
    missingEnv.push(...['APP_DOMAIN', 'FRONTEND_URL', 'CORS_ORIGIN'].filter(key => !process.env[key]));
}
const missingEmailEnv = ['BREVO_API_KEY', 'EMAIL_FROM'].filter(key => !process.env[key]);
if (missingEmailEnv.length) {
    console.warn(`[WARN] Optional email settings are missing: ${missingEmailEnv.join(', ')}. Email delivery is paused.`);
}
if (!databaseEnvIsComplete) missingEnv.push('DATABASE_URL or DB_USER/DB_HOST/DB_NAME/DB_PASSWORD/DB_PORT');

if (missingEnv.length > 0) {
    console.error(`[FATAL ERROR] Missing required .env variables: ${missingEnv.join(', ')}`);
    process.exit(1); 
}

if (process.env.NODE_ENV === 'production') {
    const weakSecrets = ['SESSION_SECRET', 'QR_SECRET'].filter(key => {
        const value = process.env[key] || '';
        return value.length < 32 || /change-me|replace-with|password/i.test(value);
    });
    if (weakSecrets.length) {
        console.error(`[FATAL ERROR] Production secrets are too weak: ${weakSecrets.join(', ')}`);
        process.exit(1);
    }
}

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', isProduction ? 1 : false);
app.use(requestLogging);

// =========================================================================
// 2. DATABASE CONNECTION & AUDIT LOGGING
// =========================================================================
async function logAudit(action, details, actorAdminId = null, targetAdminId = null) {
    try {
        await pool.query(
            'INSERT INTO audit_logs (action_type, details, actor_admin_id, target_admin_id) VALUES ($1, $2, $3, $4)',
            [action, details, actorAdminId, targetAdminId]
        );
        console.log(`\x1b[33m[AUDIT]\x1b[0m ${action}: ${details}`);
    } catch (err) {
        console.error("Failed to write to audit log.", err);
    }
}

function getAccraDate() {
    const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Africa/Accra',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
    }).formatToParts(new Date());
    const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
    return `${values.year}-${values.month}-${values.day}`;
}

function getAccraTime() {
    const parts = new Intl.DateTimeFormat('en-GB', {
        timeZone: 'Africa/Accra',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23'
    }).formatToParts(new Date());
    const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
    return `${values.hour}:${values.minute}:00`;
}

async function createExportReadyNotification(client, event) {
    const inserted = await client.query(`
        INSERT INTO admin_notifications (event_id, title, body)
        VALUES ($1, $2, $3)
        ON CONFLICT (event_id) DO NOTHING
        RETURNING id
    `, [
        event.id,
        'Attendance Excel sheet available',
        `The Excel attendance sheet for ${event.event_type} on ${event.event_date} is ready to download.`
    ]);
    if (!inserted.rowCount) return;

    const admins = await client.query(
        'SELECT id FROM admins WHERE is_active = TRUE AND is_approved = TRUE ORDER BY id'
    );
    for (const admin of admins.rows) {
        await client.query(
            'INSERT INTO admin_notification_recipients (notification_id, admin_id) VALUES ($1, $2)',
            [inserted.rows[0].id, admin.id]
        );
    }
}

async function closeEventAttendance(eventId, { actorAdminId = null, reason = 'manual', automatic = false } = {}) {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const closed = await client.query(`
            UPDATE events
            SET status = 'Closed', ended_at = COALESCE(ended_at, CURRENT_TIMESTAMP), end_reason = $2
            WHERE id = $1 AND status = 'Active'
            RETURNING id, event_type, event_date
        `, [eventId, reason]);

        if (!closed.rowCount) {
            const existing = await client.query('SELECT id, event_type, event_date, status FROM events WHERE id = $1', [eventId]);
            if (!existing.rowCount) {
                await client.query('ROLLBACK');
                return null;
            }
            await client.query('COMMIT');
            return { event: existing.rows[0], closed: false };
        }

        const event = closed.rows[0];
        const action = automatic ? 'EVENT_AUTO_ENDED' : 'EVENT_ENDED';
        const details = `${event.event_type} (${event.event_date}; event ID ${event.id}) ended; reason=${reason}`;
        await client.query(
            'INSERT INTO audit_logs (action_type, details, actor_admin_id) VALUES ($1, $2, $3)',
            [action, details, actorAdminId]
        );
        await createExportReadyNotification(client, event);
        await client.query('COMMIT');
        return { event, closed: true };
    } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        throw error;
    } finally {
        client.release();
    }
}

let expirationCheckPromise = null;
async function closeExpiredServices() {
    const today = getAccraDate();
    if (expirationCheckPromise) return expirationCheckPromise;

    expirationCheckPromise = (async () => {
        const client = await pool.connect();
        try {
            await client.query('BEGIN');
            if (today === '2026-12-30') {
                const trial = await client.query(`
                    UPDATE events
                    SET status = 'Active'
                    WHERE event_type = 'Trial Test Service'
                      AND event_date = DATE '2026-12-30'
                      AND status = 'Closed'
                      AND ended_at IS NULL
                      AND end_reason IS NULL
                      AND NOT EXISTS (SELECT 1 FROM events WHERE status = 'Active')
                    RETURNING id
                `);
                if (trial.rowCount) {
                    await client.query(
                        'INSERT INTO audit_logs (action_type, details) VALUES ($1, $2)',
                        ['TRIAL_TEST_SERVICE_OPENED', `Trial Test Service (event ID ${trial.rows[0].id}) opened for 2026-12-30 in Africa/Accra`]
                    );
                }
            }
            const expired = await client.query(`
                UPDATE events
                SET status = 'Closed', ended_at = COALESCE(ended_at, CURRENT_TIMESTAMP), end_reason = 'automatic'
                WHERE status = 'Active'
                  AND (
                      event_date < $1::date
                      OR (event_date = $1::date AND $2::time >= TIME '23:59')
                  )
                RETURNING id, event_type, event_date
            `, [today, getAccraTime()]);
            for (const event of expired.rows) {
                await client.query(
                    'INSERT INTO audit_logs (action_type, details) VALUES ($1, $2)',
                    ['EVENT_AUTO_ENDED', `${event.event_type} (${event.event_date}; event ID ${event.id}) ended; reason=service day expired`]
                );
                await createExportReadyNotification(client, event);
            }
            await endExpiredSemesters(client, { date: today, time: getAccraTime() });
            await client.query('COMMIT');
        } catch (error) {
            await client.query('ROLLBACK').catch(() => {});
            throw error;
        } finally {
            client.release();
        }
    })();

    try {
        await expirationCheckPromise;
    } finally {
        expirationCheckPromise = null;
    }
}


// =========================================================================
// 3. SECURITY MIDDLEWARE 
// =========================================================================
app.use(helmet({
    contentSecurityPolicy: {
        directives: {
            defaultSrc: ["'self'"],
        scriptSrc: ["'self'", ...inlineScriptHashes()],
            scriptSrcAttr: ["'none'"],
            styleSrc: ["'self'"],
            imgSrc: ["'self'", "data:"], 
            connectSrc: ["'self'"]
        },
    },
}));

app.use(express.json({ limit: '10kb' })); 
function normalizeOrigin(value) {
    if (!value) return null;
    const candidate = value.includes('://') ? value : `https://${value}`;
    try {
        const url = new URL(candidate);
        return url.origin;
    } catch {
        return null;
    }
}

const allowedOrigins = new Set(
    [process.env.CORS_ORIGIN, process.env.FRONTEND_URL, process.env.APP_DOMAIN]
        .flatMap(value => String(value || '').split(','))
        .map(value => normalizeOrigin(value.trim()))
        .filter(Boolean)
);

app.use(cors({
    origin(origin, callback) {
        if (!origin || allowedOrigins.has(origin)) return callback(null, true);
        return callback(new Error(`Origin not allowed by CORS: ${origin}`));
    },
    credentials: true
}));

const globalLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 500 });
app.use('/api/', globalLimiter);
const passwordResetLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 5,
    standardHeaders: true,
    legacyHeaders: false
});
const adminAuthLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 5, standardHeaders: true, legacyHeaders: false });
const memberAuthLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 5, standardHeaders: true, legacyHeaders: false });
const sensitiveAdminLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 80, standardHeaders: true, legacyHeaders: false });

// =========================================================================
// 4. PERSISTENT POSTGRESQL SESSIONS
// =========================================================================
const sessionStore = process.env.NODE_ENV === 'test' && process.env.TEST_SESSION_STORE === 'memory'
    ? new session.MemoryStore()
    : new pgSession({ pool: pool, tableName: 'session', createTableIfMissing: false });
app.use(session({
    store: sessionStore,
    secret: process.env.SESSION_SECRET,
    resave: false, saveUninitialized: false, name: 'ghamsu_sid', 
    proxy: isProduction,
    cookie: {
        maxAge: 1000 * 60 * 60 * 8,
        secure: isProduction,
        httpOnly: true,
        sameSite: 'lax',
        path: '/'
    }
}));
app.use(csrfProtection);
app.use('/api', async (req, res, next) => {
    try {
        await closeExpiredServices();
        next();
    } catch (error) {
        next(error);
    }
});
// Administrative reporting and account-management routes live in a dedicated
// router/repository boundary. The legacy attendance routes remain compatible
// while they are migrated into the same structure incrementally.
app.use('/api/admin', createAdminRouter({ pool, logAudit }));

// =========================================================================
// 5. AUTHORIZATION & VALIDATION GUARDS
// =========================================================================
const checkValidation = (req, res, next) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return res.status(400).json({ success: false, message: errors.array()[0].msg });
    next();
};

function regenerateSession(req, values) {
    const csrfToken = req.session.csrfToken;
    return new Promise((resolve, reject) => {
        req.session.regenerate(error => {
            if (error) return reject(error);
            Object.assign(req.session, values, { csrfToken });
            req.session.save(saveError => saveError ? reject(saveError) : resolve());
        });
    });
}

const attendanceService = createAttendanceService(pool);

// =========================================================================
// 6. CORE API ROUTES
// =========================================================================

app.get('/health', async (req, res) => {
    try {
        const databaseTime = await pool.checkDatabaseConnection();
        res.json({ ok: true, status: 'ready', service: 'ghamsu-attendance', database: 'connected', database_time: databaseTime });
    } catch (error) {
        console.error('[HEALTH] Database check failed:', error.message);
        res.status(503).json({ ok: false, database: 'unavailable' });
    }
});

app.get('/metrics', (req, res) => {
    const expected = process.env.METRICS_TOKEN;
    const supplied = req.get('authorization')?.replace(/^Bearer\s+/i, '');
    if (!expected || supplied !== expected) return res.status(404).end();
    res.type('text/plain').send(metrics.prometheus());
});

app.post('/api/admin-login', adminAuthLimiter, async (req, res) => {
    const email = String(req.body.email || process.env.ADMIN_EMAIL || '').trim().toLowerCase();
    const password = String(req.body.password || '');
    try {
        const result = await pool.query('SELECT id, password, is_owner FROM admins WHERE LOWER(email) = $1 AND is_active = TRUE AND is_approved = TRUE', [email]);
        const valid = result.rows.length > 0 && await bcrypt.compare(password, result.rows[0].password);
        if (!valid) {
            logAudit('ADMIN_LOGIN_FAILED', `Failed attempt for ${email || 'unknown email'} from IP: ${req.ip}`);
            return res.status(401).json({ success: false, message: 'Invalid credentials.' });
        }
        await regenerateSession(req, { isAdmin: true, adminId: result.rows[0].id, isOwner: result.rows[0].is_owner });
        logAudit('ADMIN_LOGIN', `Admin authenticated from IP: ${req.ip}`, result.rows[0].id);
        res.json({ success: true });
    } catch (error) {
        console.error('Admin login error:', error);
        res.status(500).json({ success: false, message: 'Unable to sign in.' });
    }
});

app.post('/api/member-login', memberAuthLimiter, [
    body('email').trim().escape().notEmpty(), // Switched to email for consistency with recovery
    body('password').trim().notEmpty()
], checkValidation, async (req, res) => {
    try {
        const { email, password } = req.body;
        const memberQuery = await pool.query('SELECT id, password FROM members WHERE email = $1 AND is_active = TRUE', [email]);
        if (memberQuery.rows.length === 0) return res.status(404).json({ success: false, message: "Account not found." });
        
        const isMatch = await bcrypt.compare(password, memberQuery.rows[0].password);
        if (!isMatch) return res.status(401).json({ success: false, message: "Incorrect password." });
        
        await regenerateSession(req, { memberId: memberQuery.rows[0].id });
        res.json({ success: true });
    } catch (err) { res.status(500).json({ success: false }); }
});

// PUBLIC MEMBER REGISTRATION ROUTE
app.post('/api/register', [
    body('full_name').trim().escape().notEmpty().withMessage('Full name is required.'),
    body('email').trim().isEmail().withMessage('Valid email is required.'),
    // UPDATED REGEX BELOW
    body('password').matches(/^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[\W_]).{8,}$/)
        .withMessage('Password must have uppercase, lowercase, number, and special character.')
], checkValidation, async (req, res) => {
    try {
        const { full_name, email, password } = req.body;
        const hashedPassword = await bcrypt.hash(password, 10);
        
        await pool.query(
            'INSERT INTO members (full_name, email, password) VALUES ($1, $2, $3)', 
            [full_name, email, hashedPassword]
        );
        
        logAudit('MEMBER_REGISTERED_PUBLIC', `New member self-registered: ${full_name} (${email})`);
        res.json({ success: true, message: "Registration successful!" });
    } catch (err) {
        if (err.code === '23505') {
            return res.status(400).json({ success: false, message: "This email is already registered." });
        }
        console.error("Registration Error:", err);
        res.status(500).json({ success: false, message: "Server error during registration." });
    }
});

app.post('/api/logout', (req, res) => {
    if (req.session.isAdmin) logAudit('ADMIN_LOGOUT', 'Admin logged out manually.', req.session.adminId);
    req.session.destroy();
    res.clearCookie('ghamsu_sid');
    res.json({ success: true });
});

app.get('/api/me', requireMemberAPI, async (req, res) => {
    try {
        const memberQuery = await pool.query('SELECT id, full_name, email FROM members WHERE id = $1', [req.session.memberId]);
        if (memberQuery.rows.length === 0) return res.status(404).json({ success: false });
        res.json({ success: true, member: memberQuery.rows[0] });
    } catch (err) { res.status(500).json({ success: false }); }
});

app.get('/api/member/notifications', requireMemberAPI, async (req, res) => {
    try {
        const [notifications, unread] = await Promise.all([
            pool.query(`
                SELECT n.id, n.title, n.body, n.created_at, r.read_at, r.delivered_at
                FROM notification_recipients r
                JOIN notifications n ON n.id = r.notification_id
                WHERE r.member_id = $1
                ORDER BY n.created_at DESC, n.id DESC
                LIMIT 100
            `, [req.session.memberId]),
            pool.query('SELECT COUNT(*)::int AS total FROM notification_recipients WHERE member_id = $1 AND read_at IS NULL', [req.session.memberId])
        ]);
        res.json({ success: true, unread_count: unread.rows[0].total, notifications: notifications.rows });
    } catch (error) {
        console.error('Member notification list error:', error);
        res.status(500).json({ success: false, message: 'Failed to load notifications.' });
    }
});

app.post('/api/member/notifications/:id/read', requireMemberAPI, async (req, res) => {
    const notificationId = Number(req.params.id);
    if (!Number.isSafeInteger(notificationId) || notificationId < 1) {
        return res.status(400).json({ success: false, message: 'Invalid notification ID.' });
    }
    try {
        const result = await pool.query(
            'UPDATE notification_recipients SET read_at = COALESCE(read_at, CURRENT_TIMESTAMP) WHERE notification_id = $1 AND member_id = $2 RETURNING notification_id',
            [notificationId, req.session.memberId]
        );
        if (!result.rowCount) return res.status(404).json({ success: false, message: 'Notification not found.' });
        res.json({ success: true });
    } catch (error) {
        console.error('Mark notification read error:', error);
        res.status(500).json({ success: false, message: 'Could not mark notification as read.' });
    }
});

app.post('/api/member/notifications/read-all', requireMemberAPI, async (req, res) => {
    try {
        const result = await pool.query(
            'UPDATE notification_recipients SET read_at = CURRENT_TIMESTAMP WHERE member_id = $1 AND read_at IS NULL',
            [req.session.memberId]
        );
        res.json({ success: true, updated: result.rowCount });
    } catch (error) {
        console.error('Mark all notifications read error:', error);
        res.status(500).json({ success: false, message: 'Could not mark notifications as read.' });
    }
});

// Attendance history for the currently authenticated member only.
app.get('/api/attendance/me', requireMemberAPI, async (req, res) => {
    try {
        const history = await pool.query(`
            SELECT e.event_type, e.event_date, a.check_in_time
            FROM attendance a
            JOIN events e ON e.id = a.event_id
            WHERE a.member_id = $1
            ORDER BY a.check_in_time DESC, a.id DESC
        `, [req.session.memberId]);

        res.json({ success: true, history: history.rows });
    } catch (err) {
        console.error('Member attendance history error:', err);
        res.status(500).json({ success: false, message: 'Failed to load attendance history.' });
    }
});

app.post('/api/member/profile-correction', requireMemberAPI, [
    body('message').trim().isLength({ min: 5, max: 1000 }).withMessage('Describe the profile correction in 5 to 1000 characters.')
], checkValidation, async (req, res) => {
    try {
        const member = await pool.query('SELECT id, full_name, email FROM members WHERE id = $1', [req.session.memberId]);
        if (member.rows.length === 0) return res.status(404).json({ success: false, message: 'Member account not found.' });
        const details = {
            memberId: member.rows[0].id,
            memberName: member.rows[0].full_name,
            memberEmail: member.rows[0].email,
            message: req.body.message
        };
        await pool.query(
            'INSERT INTO audit_logs (action_type, details) VALUES ($1, $2)',
            ['PROFILE_CORRECTION_REQUESTED', JSON.stringify(details)]
        );
        res.json({ success: true, message: 'Your profile correction request was sent to the admin team.' });
    } catch (err) {
        console.error('Profile correction request error:', err);
        res.status(500).json({ success: false, message: 'Could not send your request. Please try again.' });
    }
});

app.post('/api/admin/attendance/:id/correction', sensitiveAdminLimiter, requireAdminAPI, [
    body('reason').trim().isLength({ min: 5, max: 500 }).withMessage('Enter a correction reason between 5 and 500 characters.')
], checkValidation, async (req, res) => {
    const attendanceId = Number(req.params.id);
    if (!Number.isSafeInteger(attendanceId) || attendanceId < 1) {
        return res.status(400).json({ success: false, message: 'Invalid attendance record ID.' });
    }

    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const record = await client.query(`
            SELECT a.id, a.event_id, a.member_id, m.full_name, e.event_type
            FROM attendance a
            JOIN members m ON m.id = a.member_id
            JOIN events e ON e.id = a.event_id
            WHERE a.id = $1
            FOR UPDATE OF a
        `, [attendanceId]);

        if (record.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ success: false, message: 'Attendance record not found.' });
        }

        const removed = record.rows[0];
        await client.query('SELECT pg_advisory_xact_lock($1, $2)', [removed.event_id, removed.member_id]);
        await client.query('DELETE FROM attendance WHERE id = $1', [attendanceId]);
        await client.query(
            'INSERT INTO audit_logs (action_type, details, actor_admin_id) VALUES ($1, $2, $3)',
            ['ATTENDANCE_CORRECTED', `Removed attendance record ${attendanceId} for ${removed.full_name} from ${removed.event_type} (event ${removed.event_id}); reason: ${req.body.reason}; actor admin ${req.session.adminId}`, req.session.adminId]
        );
        await client.query('COMMIT');

        res.json({ success: true, message: `Attendance corrected for ${removed.full_name}.` });
    } catch (err) {
        if (client) await client.query('ROLLBACK').catch(() => {});
        console.error('Attendance correction error:', err);
        res.status(500).json({ success: false, message: 'Could not correct attendance. No change was saved.' });
    } finally {
        if (client) client.release();
    }
});

app.post('/api/members', sensitiveAdminLimiter, requireAdminAPI, [
    body('full_name').trim().escape().notEmpty().withMessage('Full name is required.'),
    body('email').trim().isEmail().withMessage('Valid email is required.'),
    body('password').matches(/^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[@$!%*?&])[A-Za-z\d@$!%*?&]{8,}$/)
        .withMessage('Password must have uppercase, lowercase, number, and special character.')
], checkValidation, async (req, res) => {
    try {
        const { full_name, email, password } = req.body;
        const hashedPassword = await bcrypt.hash(password, 10);
        await pool.query('INSERT INTO members (full_name, email, password) VALUES ($1, $2, $3)', [full_name, email, hashedPassword]);
        logAudit('MEMBER_REGISTERED', `Registered new member: ${full_name} (${email})`, req.session.adminId);
        res.json({ success: true, message: "Member registered successfully!" });
    } catch (err) {
        if (err.code === '23505') return res.status(400).json({ success: false, message: "Email already registered." });
        res.status(500).json({ success: false, message: "Server error." });
    }
});

// Service days are evaluated in Accra time, independently of the host timezone.
app.post('/api/events', sensitiveAdminLimiter, requireAdminAPI, [
    body('event_type').trim().escape().notEmpty(),
    body('record_type').isIn(['semester', 'trial']).withMessage('Choose Semester Attendance or Trial Attendance Records.'),
    body('semester_id').optional({ values: 'null' }).isInt({ min: 1 })
], checkValidation, async (req, res, next) => {
    const client = await pool.connect();
    try {
        const { event_type, record_type: recordType } = req.body;
        const today = getAccraDate();
        const weekday = new Date(`${today}T00:00:00Z`).getUTCDay();
        
        const strictDays = {
            'Sunday Service': 0,
            'Monday Service': 1,
            'Tuesday Service': 2
        };

        if (strictDays[event_type] !== undefined && strictDays[event_type] !== weekday) {
            return res.status(400).json({ success: false, message: `Cannot start a ${event_type} today. Please check the calendar.` });
        }
        if (event_type === 'Trial Test Service' && today !== '2026-12-30') {
            return res.status(400).json({ success: false, message: 'Trial Test Service is only available on 2026-12-30 in Africa/Accra.' });
        }

        let semesterId = null;
        if (recordType === 'semester') {
            if (!req.body.semester_id) {
                return res.status(400).json({ success: false, message: 'Select an active semester before starting Semester Attendance.' });
            }
            await client.query('BEGIN');
            const semester = await client.query(
                "SELECT id, label, start_date, end_date FROM semesters WHERE id = $1 AND status = 'active' FOR SHARE",
                [req.body.semester_id]
            );
            if (!semester.rowCount) {
                await client.query('ROLLBACK');
                return res.status(409).json({ success: false, message: 'The selected semester is not active. Choose Trial Attendance Records or an active semester.' });
            }
            if (today < String(semester.rows[0].start_date).slice(0, 10) || today > String(semester.rows[0].end_date).slice(0, 10)) {
                await client.query('ROLLBACK');
                return res.status(400).json({ success: false, message: 'Today is outside the selected semester dates.' });
            }
            semesterId = semester.rows[0].id;
        } else if (req.body.semester_id) {
            return res.status(400).json({ success: false, message: 'Trial Attendance Records cannot be linked to a semester.' });
        } else {
            await client.query('BEGIN');
        }
        const newEvent = await client.query(`
            INSERT INTO events (event_type, event_date, record_type, semester_id)
            VALUES ($1, $2::date, $3, $4) RETURNING *
        `, [event_type, today, recordType, semesterId]);
        await client.query(
            'INSERT INTO audit_logs (action_type, details, actor_admin_id) VALUES ($1, $2, $3)',
            ['EVENT_STARTED', `Started ${event_type} (ID ${newEvent.rows[0].id}) in ${recordType} attendance.`, req.session.adminId]
        );
        await client.query('COMMIT');
        res.json({ success: true, message: "Event started!", event: newEvent.rows[0] });
    } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        next(err);
    } finally {
        client.release();
    }
});

// END ATTENDANCE TOGGLE
app.post('/api/events/:id/end', sensitiveAdminLimiter, requireAdminAPI, async (req, res) => {
    try {
        const result = await closeEventAttendance(Number(req.params.id), {
            actorAdminId: req.session.adminId,
            reason: 'manual'
        });
        if (!result) return res.status(404).json({ success: false, message: 'Event not found.' });
        res.json({ success: true, message: "Attendance closed. No further check-ins accepted.", event: result.event });
    } catch (err) { res.status(500).json({ success: false }); }
});

const ExcelJS = require('exceljs');

// EXPORT ATTENDANCE TO EXCEL
app.get('/api/events/:id/export', sensitiveAdminLimiter, requireAdminAPI, async (req, res) => {
    try {
        const { id } = req.params;

        // 1. Fetch event details for the filename
        const eventQuery = await pool.query('SELECT event_type, event_date FROM events WHERE id = $1', [id]);
        if (eventQuery.rows.length === 0) {
            return res.status(404).json({ success: false, message: "Event not found." });
        }
        const event = eventQuery.rows[0];
        const eventDate = String(event.event_date).slice(0, 10);
        const safeEventType = event.event_type.replace(/[^A-Za-z0-9_-]+/g, '_');

        // 2. Fetch all checked-in members for this specific event
        const attendanceQuery = await pool.query(`
            SELECT m.full_name, m.email, a.check_in_time 
            FROM attendance a 
            JOIN members m ON a.member_id = m.id 
            WHERE a.event_id = $1 
            ORDER BY a.check_in_time ASC
        `, [id]);

        // 3. Initialize the Excel Workbook
        const workbook = new ExcelJS.Workbook();
        const worksheet = workbook.addWorksheet('Attendance Report');

        // 4. Define the Columns
        worksheet.columns = [
            { header: 'Full Name', key: 'full_name', width: 25 },
            { header: 'Email Address', key: 'email', width: 30 },
            { header: 'Check-in Time', key: 'check_in_time', width: 20 }
        ];

        // Style the Header Row (Deep Blue background, White text to match UI)
        worksheet.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
        worksheet.getRow(1).fill = {
            type: 'pattern',
            pattern: 'solid',
            fgColor: { argb: 'FF1E3A8A' } // Tailwind brand-blue
        };

        // 5. Populate the Rows
        attendanceQuery.rows.forEach(record => {
            worksheet.addRow({
                full_name: record.full_name,
                email: record.email,
                check_in_time: new Date(record.check_in_time).toLocaleTimeString()
            });
        });

        // 6. Set Response Headers to trigger a file download
        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition', `attachment; filename="Attendance_${safeEventType}_${eventDate}.xlsx"`);

        // 7. Write the file to the response stream
        await workbook.xlsx.write(res);
        res.end();

        logAudit('EXCEL_EXPORT', `Exported attendance for event ID: ${id} (${event.event_type}, ${eventDate})`, req.session.adminId);
    } catch (err) {
        console.error("Excel Export Error:", err);
        res.status(500).json({ success: false, message: "Failed to generate Excel report." });
    }
});

app.get('/api/admin/attendance/export', sensitiveAdminLimiter, requireAdminAPI, async (req, res) => {
    const eventType = typeof req.query.event_type === 'string' && req.query.event_type ? req.query.event_type : null;
    const startDate = typeof req.query.start_date === 'string' && req.query.start_date ? req.query.start_date : null;
    const endDate = typeof req.query.end_date === 'string' && req.query.end_date ? req.query.end_date : null;
    const validDate = value => {
        if (!value) return true;
        if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
        const parsed = new Date(`${value}T00:00:00Z`);
        return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
    };

    if ((eventType && eventType.length > 50) || !validDate(startDate) || !validDate(endDate) || (startDate && endDate && startDate > endDate)) {
        return res.status(400).json({ success: false, message: 'Choose a valid service type and date range.' });
    }

    try {
        const records = await pool.query(`
            SELECT m.full_name, m.email, e.event_type, e.event_date, a.check_in_time
            FROM attendance a
            JOIN members m ON m.id = a.member_id
            JOIN events e ON e.id = a.event_id
            WHERE ($1::varchar IS NULL OR e.event_type = $1)
              AND ($2::date IS NULL OR e.event_date >= $2::date)
              AND ($3::date IS NULL OR e.event_date <= $3::date)
            ORDER BY e.event_date DESC, e.id DESC, a.check_in_time ASC
        `, [eventType, startDate, endDate]);

        const workbook = new ExcelJS.Workbook();
        const worksheet = workbook.addWorksheet('Attendance');
        worksheet.columns = [
            { header: 'Full Name', key: 'full_name', width: 28 },
            { header: 'Email', key: 'email', width: 34 },
            { header: 'Service', key: 'event_type', width: 22 },
            { header: 'Event Date', key: 'event_date', width: 16 },
            { header: 'Check-In Time', key: 'check_in_time', width: 24 }
        ];
        worksheet.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
        worksheet.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1E3A8A' } };
        records.rows.forEach(record => worksheet.addRow({
            full_name: record.full_name,
            email: record.email,
            event_type: record.event_type,
            event_date: new Date(`${record.event_date}T00:00:00`).toLocaleDateString(),
            check_in_time: new Date(record.check_in_time).toLocaleString()
        }));

        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition', 'attachment; filename="Attendance_Filtered.xlsx"');
        await workbook.xlsx.write(res);
        res.end();
        logAudit('FILTERED_ATTENDANCE_EXPORT', `Exported ${records.rows.length} attendance records; type=${eventType || 'all'}, from=${startDate || 'any'}, to=${endDate || 'any'}`, req.session.adminId);
    } catch (err) {
        console.error('Filtered attendance export error:', err);
        if (!res.headersSent) res.status(500).json({ success: false, message: 'Failed to generate attendance export.' });
    }
});

app.get('/api/events', requireAdminAPI, async (req, res) => {
    try {
        const recentEvents = await pool.query('SELECT * FROM events ORDER BY created_at DESC LIMIT 5');
        res.json({ success: true, events: recentEvents.rows });
    } catch (err) { res.status(500).json({ success: false }); }
});

app.get('/api/admin/stats', requireAdminAPI, async (req, res) => {
    try {
        const period = req.query.period === 'monthly' ? 'month' : 'week';
        const lookback = period === 'month' ? '12 months' : '8 weeks';
        const [memberCount, activeService, trends, recentServices, goalResult] = await Promise.all([
            pool.query('SELECT COUNT(*)::int AS total FROM members WHERE is_active = TRUE'),
            pool.query(`
                SELECT e.id, e.event_type, e.event_date, COUNT(a.id)::int AS check_ins
                FROM events e
                LEFT JOIN attendance a ON a.event_id = e.id
                WHERE e.status = 'Active'
                GROUP BY e.id
                ORDER BY e.id DESC
                LIMIT 1
            `),
            pool.query(`
                SELECT DATE_TRUNC('${period}', e.event_date)::date AS period_start, COUNT(a.id)::int AS check_ins
                FROM events e
                LEFT JOIN attendance a ON a.event_id = e.id
                WHERE e.event_date >= CURRENT_DATE - INTERVAL '${lookback}'
                GROUP BY period_start
                ORDER BY period_start ASC
            `),
            pool.query(`
                SELECT e.id, e.event_type, e.event_date, COUNT(a.id)::int AS check_ins
                FROM events e
                LEFT JOIN attendance a ON a.event_id = e.id
                GROUP BY e.id
                ORDER BY e.event_date DESC, e.id DESC
                LIMIT 2
            `),
            pool.query("SELECT details FROM audit_logs WHERE action_type = 'ATTENDANCE_GOAL_SET' ORDER BY id DESC LIMIT 1")
        ]);

        res.json({
            success: true,
            period,
            totalMembers: memberCount.rows[0].total,
            attendanceGoal: goalResult.rows.length ? Number.parseInt(goalResult.rows[0].details, 10) : 100,
            activeService: activeService.rows[0] || null,
            trends: trends.rows,
            recentServices: recentServices.rows.reverse()
        });
    } catch (err) {
        console.error('Admin statistics error:', err);
        res.status(500).json({ success: false, message: 'Failed to load dashboard statistics.' });
    }
});

app.post('/api/admin/attendance-goal', requireAdminAPI, [
    body('goal').isInt({ min: 1, max: 100000 }).withMessage('Attendance target must be between 1 and 100,000.')
], checkValidation, async (req, res) => {
    try {
        const goal = Number(req.body.goal);
        await pool.query(
            'INSERT INTO audit_logs (action_type, details, actor_admin_id) VALUES ($1, $2, $3)',
            ['ATTENDANCE_GOAL_SET', String(goal), req.session.adminId]
        );
        res.json({ success: true, attendanceGoal: goal });
    } catch (err) {
        console.error('Attendance goal save error:', err);
        res.status(500).json({ success: false, message: 'Failed to save attendance target.' });
    }
});

app.get('/api/admin/active-service', requireAdminAPI, async (req, res) => {
    try {
        const eventResult = await pool.query(`
            SELECT id, event_type, event_date, status
            FROM events
            ORDER BY CASE WHEN status = 'Active' THEN 0 ELSE 1 END, id DESC
            LIMIT 1
        `);
        const event = eventResult.rows[0] || null;
        if (!event) return res.json({ success: true, event: null, check_ins: 0, recent_check_ins: [] });

        const [countResult, recentResult] = await Promise.all([
            pool.query('SELECT COUNT(*)::int AS total FROM attendance WHERE event_id = $1', [event.id]),
            pool.query(`
                SELECT a.id AS attendance_id, m.full_name, a.check_in_time
                FROM attendance a
                JOIN members m ON m.id = a.member_id
                WHERE a.event_id = $1
                ORDER BY a.check_in_time DESC, a.id DESC
                LIMIT 8
            `, [event.id])
        ]);

        res.json({
            success: true,
            event,
            check_ins: countResult.rows[0].total,
            recent_check_ins: recentResult.rows
        });
    } catch (err) {
        console.error('Active service dashboard error:', err);
        res.status(500).json({ success: false, message: 'Failed to load live service activity.' });
    }
});

app.get('/api/members', requireAdminAPI, async (req, res) => {
    try {
        const hasPaging = req.query.page !== undefined || req.query.limit !== undefined || req.query.search !== undefined || req.query.status !== undefined;
        const search = typeof req.query.search === 'string' ? req.query.search.trim().slice(0, 120) : '';
        if (req.query.status !== undefined && !['active', 'disabled', 'all'].includes(req.query.status)) {
            return res.status(400).json({ success: false, message: 'Choose active, disabled, or all member statuses.' });
        }
        const status = ['active', 'disabled', 'all'].includes(req.query.status) ? req.query.status : 'all';
        if (hasPaging) {
            const page = Number(req.query.page || 1);
            const limit = Number(req.query.limit || 25);
            if (!Number.isInteger(page) || page < 1 || !Number.isInteger(limit) || limit < 1 || limit > 100) {
                return res.status(400).json({ success: false, message: 'Choose a valid member page and page size.' });
            }
            const active = status === 'all' ? null : status === 'active';
            const values = [`%${search}%`, active, limit, (page - 1) * limit];
            const [members, count] = await Promise.all([
                pool.query(`
                    SELECT id, full_name, email, is_active FROM members
                    WHERE ($1::text = '%%' OR full_name ILIKE $1 OR email ILIKE $1)
                      AND ($2::boolean IS NULL OR is_active = $2)
                    ORDER BY full_name ASC, id ASC LIMIT $3 OFFSET $4
                `, values),
                pool.query(`
                    SELECT COUNT(*)::int AS total FROM members
                    WHERE ($1::text = '%%' OR full_name ILIKE $1 OR email ILIKE $1)
                      AND ($2::boolean IS NULL OR is_active = $2)
                `, values.slice(0, 2))
            ]);
            return res.json({ success: true, members: members.rows, pagination: { page, limit, total: count.rows[0].total, pages: Math.ceil(count.rows[0].total / limit) } });
        }
        const allMembers = await pool.query('SELECT id, full_name, email, is_active FROM members ORDER BY full_name ASC');
        res.json({ success: true, members: allMembers.rows });
    } catch (err) { res.status(500).json({ success: false }); }
});

app.get('/api/admin/members/export.csv', sensitiveAdminLimiter, requireAdminAPI, async (req, res) => {
    try {
        const result = await pool.query('SELECT id, full_name, email, is_active, created_at FROM members ORDER BY full_name, id');
        const csvValue = value => {
            let text = String(value ?? '');
            if (/^[\s]*[=+\-@]/.test(text)) text = `'${text}`;
            return `"${text.replace(/"/g, '""')}"`;
        };
        const lines = [
            ['ID', 'Full Name', 'Email', 'Status', 'Created At'].map(csvValue).join(','),
            ...result.rows.map(member => [member.id, member.full_name, member.email, member.is_active ? 'Active' : 'Disabled', member.created_at.toISOString()].map(csvValue).join(','))
        ];
        await pool.query(
            'INSERT INTO audit_logs (action_type, details, actor_admin_id) VALUES ($1, $2, $3)',
            ['MEMBER_CSV_EXPORT', `Exported ${result.rowCount} member records`, req.session.adminId]
        );
        res.type('text/csv').setHeader('Content-Disposition', 'attachment; filename="members.csv"').send(lines.join('\r\n'));
    } catch (error) {
        console.error('Member CSV export error:', error);
        res.status(500).json({ success: false, message: 'Failed to export members.' });
    }
});

app.patch('/api/admin/members/:id/status', sensitiveAdminLimiter, requireAdminAPI, [
    param('id').isInt({ min: 1 }),
    body('is_active').isBoolean()
], checkValidation, async (req, res) => {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const result = await client.query(
            'UPDATE members SET is_active = $1 WHERE id = $2 RETURNING id, full_name, email, is_active',
            [req.body.is_active, req.params.id]
        );
        if (!result.rowCount) {
            await client.query('ROLLBACK');
            return res.status(404).json({ success: false, message: 'Member not found.' });
        }
        if (!req.body.is_active) await client.query("DELETE FROM session WHERE sess->>'memberId' = $1", [String(req.params.id)]);
        await client.query(
            'INSERT INTO audit_logs (action_type, details, actor_admin_id) VALUES ($1, $2, $3)',
            ['MEMBER_STATUS_CHANGED', `${result.rows[0].email}: active=${result.rows[0].is_active}`, req.session.adminId]
        );
        await client.query('COMMIT');
        res.json({ success: true, member: result.rows[0] });
    } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        console.error('Member status update error:', error);
        res.status(500).json({ success: false, message: 'Could not update member status.' });
    } finally { client.release(); }
});

app.get('/api/admin/members/:id', requireAdminAPI, async (req, res) => {
    const memberId = Number(req.params.id);
    if (!Number.isSafeInteger(memberId) || memberId < 1) {
        return res.status(400).json({ success: false, message: 'Invalid member ID.' });
    }

    try {
        const [memberResult, historyResult, requestsResult] = await Promise.all([
            pool.query('SELECT id, full_name, email, created_at FROM members WHERE id = $1', [memberId]),
            pool.query(`
                SELECT a.id AS attendance_id, e.event_type, e.event_date, a.check_in_time
                FROM attendance a
                JOIN events e ON e.id = a.event_id
                WHERE a.member_id = $1
                ORDER BY a.check_in_time DESC, a.id DESC
            `, [memberId]),
            pool.query(`
                SELECT details, created_at
                FROM audit_logs
                WHERE action_type = 'PROFILE_CORRECTION_REQUESTED'
                  AND details::jsonb ->> 'memberId' = $1
                ORDER BY created_at DESC
                LIMIT 20
            `, [String(memberId)])
        ]);

        if (memberResult.rows.length === 0) {
            return res.status(404).json({ success: false, message: 'Member not found.' });
        }
        const profileRequests = requestsResult.rows.map(request => ({
            ...JSON.parse(request.details),
            created_at: request.created_at
        }));
        res.json({ success: true, member: memberResult.rows[0], attendance: historyResult.rows, profile_requests: profileRequests });
    } catch (err) {
        console.error('Admin member profile error:', err);
        res.status(500).json({ success: false, message: 'Failed to load member profile.' });
    }
});

app.get('/api/qr-generate/:eventId', sensitiveAdminLimiter, requireAdminAPI, async (req, res) => {
    try {
        const eventId = Number(req.params.eventId);
        const event = await pool.query("SELECT id FROM events WHERE id = $1 AND status = 'Active'", [eventId]);
        if (!event.rowCount) return res.status(404).json({ success: false, message: 'No active service found for this QR code.' });
        const baseUrl = (process.env.FRONTEND_URL || `${req.protocol}://${req.get('host')}`).replace(/\/$/, '');
        const token = createServiceQrToken(eventId, process.env.QR_SECRET);
        const scanUrl = `${baseUrl}/sign-in.html?token=${encodeURIComponent(token)}`;
        const qrImage = await QRCode.toDataURL(scanUrl, {
            width: 440,
            margin: 2,
            color: { dark: '#0f172a', light: '#ffffff' }
        });
        
        res.json({ success: true, qrImage, token });
    } catch (err) { res.status(500).json({ success: false, message: "Failed to generate QR Code." }); }
});

app.post('/api/attendance', requireMemberAPI, [body('token').trim().notEmpty()], checkValidation, async (req, res) => {
    try {
        const { token } = req.body; 
        const verified = verifyServiceQrToken(token, process.env.QR_SECRET);
        if (!verified) return res.status(400).json({ success: false, message: 'Malformed or tampered QR Code.' });
        if (verified.expired) return res.status(410).json({ success: false, message: 'QR Code expired. Scan the current service code.' });

        const memberId = req.session.memberId;
        const memberQuery = await pool.query('SELECT full_name FROM members WHERE id = $1', [memberId]);
        await attendanceService.record(verified.eventId, Number(memberId));
        res.json({ success: true, message: `Welcome, ${memberQuery.rows[0].full_name}! You are checked in.` });
    } catch (err) {
        if (err.code === 'ALREADY_CHECKED_IN') return res.status(409).json({ success: false, message: err.message });
        if (err.code === 'EVENT_CLOSED') return res.status(403).json({ success: false, message: err.message });
        res.status(500).json({ success: false, message: "System error during check-in." });
    }
});

app.post('/api/admin/attendance/manual', sensitiveAdminLimiter, requireAdminAPI, [
    body('member_id').isInt({ min: 1 }).withMessage('Select a valid member.')
], checkValidation, async (req, res) => {
    try {
        const activeEvent = await pool.query("SELECT id FROM events WHERE status = 'Active' ORDER BY id DESC LIMIT 1");
        if (activeEvent.rows.length === 0) {
            return res.status(409).json({ success: false, message: 'There is no open service to check in to.' });
        }

        const memberId = Number(req.body.member_id);
        const member = await pool.query('SELECT id, full_name FROM members WHERE id = $1 AND is_active = TRUE', [memberId]);
        if (member.rows.length === 0) return res.status(404).json({ success: false, message: 'Active member not found.' });

        await attendanceService.record(Number(activeEvent.rows[0].id), memberId, { method: 'manual', actorAdminId: req.session.adminId });
        logAudit('MANUAL_CHECK_IN', `Admin checked in ${member.rows[0].full_name} for event ${activeEvent.rows[0].id}`, req.session.adminId);
        res.json({ success: true, message: `${member.rows[0].full_name} checked in.` });
    } catch (err) {
        if (err.code === 'ALREADY_CHECKED_IN') return res.status(409).json({ success: false, message: err.message });
        if (err.code === 'EVENT_CLOSED') return res.status(409).json({ success: false, message: err.message });
        console.error('Manual check-in error:', err);
        res.status(500).json({ success: false, message: 'Could not record this check-in.' });
    }
});

app.get('/api/member-history/:id', requireMemberAPI, async (req, res) => {
    if (req.params.id != req.session.memberId && !req.session.isAdmin) return res.status(403).json({ success: false, message: "Unauthorized." });
    try {
        const historyQuery = await pool.query(`SELECT e.event_type, e.created_at FROM attendance a JOIN events e ON a.event_id = e.id WHERE a.member_id = $1 ORDER BY e.created_at DESC`, [req.params.id]);
        res.json({ success: true, history: historyQuery.rows });
    } catch (err) { res.status(500).json({ success: false }); }
});

app.post('/api/followup', sensitiveAdminLimiter, requireAdminAPI, async (req, res, next) => {
    const eventId = Number(req.body.event_id);
    if (!Number.isInteger(eventId) || eventId < 1) {
        return res.status(400).json({ success: false, message: 'Choose a valid service for follow-up.' });
    }
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const event = await client.query('SELECT id, event_type, event_date FROM events WHERE id = $1', [eventId]);
        if (!event.rowCount) {
            await client.query('ROLLBACK');
            return res.status(404).json({ success: false, message: 'Service not found.' });
        }
        const absent = await client.query(`
            SELECT m.id FROM members m
            WHERE m.is_active = TRUE
              AND NOT EXISTS (SELECT 1 FROM attendance a WHERE a.event_id = $1 AND a.member_id = m.id)
            ORDER BY m.id
        `, [eventId]);
        if (!absent.rowCount) {
            await client.query('COMMIT');
            return res.json({ success: true, recipient_count: 0, message: '100% attendance. No in-app reminders were needed.' });
        }
        const notification = await client.query(`
            INSERT INTO notifications (title, body, audience, event_id, created_by_admin_id)
            VALUES ($1, $2, 'event_absent', $3, $4) RETURNING id
        `, [
            'We missed you at service',
            'We noticed you missed the recent service. We hope you are doing well and would be glad to see you at the next service.',
            eventId,
            req.session.adminId
        ]);
        for (const member of absent.rows) {
            await client.query(
                'INSERT INTO notification_recipients (notification_id, member_id) VALUES ($1, $2)',
                [notification.rows[0].id, member.id]
            );
        }
        await client.query(
            'INSERT INTO audit_logs (action_type, details, actor_admin_id) VALUES ($1, $2, $3)',
            ['FOLLOW_UP_TRIGGERED', `Sent in-app reminder to ${absent.rowCount} absent member(s) for ${event.rows[0].event_type} (${event.rows[0].event_date}).`, req.session.adminId]
        );
        await client.query('COMMIT');
        res.json({ success: true, recipient_count: absent.rowCount, message: `In-app reminders sent to ${absent.rowCount} member(s).` });
    } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        next(error);
    } finally {
        client.release();
    }
});

// Password recovery remains generic while external email delivery is paused.
const passwordResetMessage = 'Email delivery is paused. Please contact an administrator for help resetting your password.';
app.post('/api/forgot-password', passwordResetLimiter, [body('email').trim().normalizeEmail().isEmail()], async (req, res, next) => {
    if (!validationResult(req).isEmpty()) return res.json({ success: true, message: passwordResetMessage });
    try {
        const email = req.body.email.toLowerCase();
        const member = await pool.query('SELECT id, email FROM members WHERE email = $1', [email]);
        if (member.rows.length === 0) return res.status(200).json({ success: true, message: passwordResetMessage });
        logAudit(
            'PASSWORD_RESET_REQUEST',
            `Password recovery requested for member ID ${member.rows[0].id}; external email delivery is paused.`
        );
        res.json({ success: true, message: passwordResetMessage });
    } catch (error) {
        next(error);
    }
});

app.get('/api/password-reset/validate', async (req, res) => {
    const token = typeof req.query.token === 'string' ? req.query.token : '';
    if (!token) return res.status(400).json({ success: false, message: 'Invalid or expired reset link.' });
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    const result = await pool.query(
        'SELECT 1 FROM password_reset_tokens WHERE token_hash = $1 AND used_at IS NULL AND expires_at > CURRENT_TIMESTAMP',
        [tokenHash]
    );
    if (!result.rows.length) return res.status(400).json({ success: false, message: 'Invalid or expired reset link.' });
    res.json({ success: true });
});

app.post('/api/reset-password', [
    body('token').trim().notEmpty(),
    body('new_password').matches(/^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[@$!%*?&])[A-Za-z\d@$!%*?&]{8,}$/)
        .withMessage('Password must have uppercase, lowercase, number, and special character.')
], checkValidation, async (req, res) => {
    let client;
    try {
        const { token, new_password } = req.body;
        const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
        client = await pool.connect();
        await client.query('BEGIN');
        const tokenResult = await client.query(
            `SELECT id, member_id FROM password_reset_tokens
             WHERE token_hash = $1 AND used_at IS NULL AND expires_at > CURRENT_TIMESTAMP
             FOR UPDATE`,
            [tokenHash]
        );
        if (!tokenResult.rows.length) {
            await client.query('ROLLBACK');
            return res.status(400).json({ success: false, message: 'Invalid or expired reset link.' });
        }
        const hashedPassword = await bcrypt.hash(new_password, 12);
        await client.query('UPDATE members SET password = $1 WHERE id = $2', [hashedPassword, tokenResult.rows[0].member_id]);
        await client.query("DELETE FROM session WHERE sess->>'memberId' = $1", [String(tokenResult.rows[0].member_id)]);
        await client.query('UPDATE password_reset_tokens SET used_at = CURRENT_TIMESTAMP WHERE member_id = $1 AND used_at IS NULL', [tokenResult.rows[0].member_id]);
        await client.query('COMMIT');
        
        logAudit('PASSWORD_RESET', `Password updated successfully for member ID: ${tokenResult.rows[0].member_id}`);
        res.json({ success: true, message: "Password updated successfully." });
    } catch (err) { 
        if (client) await client.query('ROLLBACK').catch(() => {});
        res.status(400).json({ success: false, message: "Invalid request." }); 
    } finally {
        if (client) client.release();
    }
});

// USHER QR SCAN ATTENDANCE ROUTE
app.post('/api/attendance/scan', sensitiveAdminLimiter, requireAdminAPI, async (req, res) => {
    try {
        const { qr_data, event_id } = req.body; // Member QR contains the member email or identifier.
        const activeEvent = event_id
            ? await pool.query("SELECT id FROM events WHERE id = $1 AND status = 'Active'", [event_id])
            : await pool.query("SELECT id FROM events WHERE status = 'Active' ORDER BY id DESC LIMIT 1");
        if (activeEvent.rows.length === 0) {
            return res.status(409).json({ success: false, message: "No open service is available for this check-in." });
        }
        const eventId = activeEvent.rows[0].id;

        const member = await pool.query('SELECT id, full_name FROM members WHERE email = $1 AND is_active = TRUE', [qr_data]);
        if (member.rows.length === 0) {
            return res.status(404).json({ success: false, message: "Member not found in database." });
        }
        await attendanceService.record(Number(eventId), Number(member.rows[0].id), { method: 'admin_qr', actorAdminId: req.session.adminId });
        
        logAudit('QR_CHECK_IN', `Checked in member: ${member.rows[0].full_name}`, req.session.adminId);
        res.json({ success: true, member_name: member.rows[0].full_name, message: "Successfully checked in!" });
    } catch (err) {
        if (err.code === 'ALREADY_CHECKED_IN') return res.status(409).json({ success: false, message: err.message });
        if (err.code === 'EVENT_CLOSED') return res.status(409).json({ success: false, message: err.message });
        console.error("Scan Error:", err);
        res.status(500).json({ success: false, message: "Server error recording attendance." });
    }
});


// GET ABSENTEES FOR THE MOST RECENT SERVICE
app.get('/api/attendance/absentees', requireAdminAPI, async (req, res) => {
    try {
        const latestEvent = await pool.query('SELECT id, event_type, event_date FROM events ORDER BY event_date DESC, id DESC LIMIT 1');
        
        if (latestEvent.rows.length === 0) {
            return res.json({ success: true, event: null, absentees: [] });
        }
        
        const eventId = latestEvent.rows[0].id;
        const absenteesQuery = `
            SELECT id, full_name, email 
            FROM members 
            WHERE is_active = TRUE
              AND id NOT IN (
                SELECT member_id 
                FROM attendance 
                WHERE event_id = $1
            )
            ORDER BY full_name ASC;
        `;
        
        const absentees = await pool.query(absenteesQuery, [eventId]);
        const contacts = await pool.query(`
            SELECT details, created_at
            FROM audit_logs
            WHERE action_type = 'FOLLOW_UP_CONTACT_RECORDED'
              AND details::jsonb ->> 'eventId' = $1
            ORDER BY created_at DESC
        `, [String(eventId)]);
        const latestContactByMember = new Map();
        contacts.rows.forEach(record => {
            try {
                const detail = JSON.parse(record.details);
                if (!latestContactByMember.has(String(detail.memberId))) {
                    latestContactByMember.set(String(detail.memberId), {
                        outcome: detail.outcome,
                        contact_method: detail.contactMethod,
                        note: detail.note || '',
                        created_at: record.created_at
                    });
                }
            } catch (_) { /* Ignore malformed historical details. */ }
        });

        res.json({ 
            success: true, 
            event: { id: eventId, name: latestEvent.rows[0].event_type, date: latestEvent.rows[0].event_date },
            absentees: absentees.rows.map(person => ({
                ...person,
                last_contact: latestContactByMember.get(String(person.id)) || null
            }))
        });
    } catch (err) {
        console.error("Follow-up Error:", err);
        res.status(500).json({ success: false, message: "Server error fetching absentees." });
    }
});

app.post('/api/followup/contact', sensitiveAdminLimiter, requireAdminAPI, [
    body('event_id').isInt({ min: 1 }),
    body('member_id').isInt({ min: 1 }),
    body('outcome').isIn(['contacted', 'no_response', 'follow_up_needed', 'resolved']),
    body('contact_method').isIn(['email', 'phone', 'in_person']),
    body('note').optional({ values: 'falsy' }).trim().isLength({ max: 500 })
], checkValidation, async (req, res, next) => {
    let client;
    try {
        const eventId = Number(req.body.event_id);
        const memberId = Number(req.body.member_id);
        const absentee = await pool.query(`
            SELECT m.id, m.full_name, e.record_type, e.semester_id
            FROM members m
            JOIN events e ON e.id = $2
            WHERE m.id = $1
              AND m.is_active = TRUE
              AND NOT EXISTS (
                  SELECT 1 FROM attendance a WHERE a.event_id = $2 AND a.member_id = m.id
              )
        `, [memberId, eventId]);
        if (absentee.rows.length === 0) {
            return res.status(409).json({ success: false, message: 'Member or event was not found, or this member attended the service.' });
        }

        const details = {
            eventId,
            memberId,
            memberName: absentee.rows[0].full_name,
            outcome: req.body.outcome,
            contactMethod: req.body.contact_method,
            note: req.body.note || ''
        };
        const status = req.body.outcome === 'follow_up_needed'
            ? 'no_response'
            : req.body.outcome === 'resolved' ? 'contacted' : req.body.outcome;
        client = await pool.connect();
        await client.query('BEGIN');
        const record = await client.query(`
            INSERT INTO follow_up_contacts (
                member_id, record_type, semester_id, event_id, status, channel, note,
                contacted_by_admin_id, contacted_at
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, CURRENT_TIMESTAMP)
            RETURNING created_at
        `, [
            memberId,
            absentee.rows[0].record_type || 'trial',
            absentee.rows[0].semester_id,
            eventId,
            status,
            req.body.contact_method,
            req.body.note || '',
            req.session.adminId
        ]);
        await client.query(
            'INSERT INTO audit_logs (action_type, details, actor_admin_id) VALUES ($1, $2, $3)',
            ['FOLLOW_UP_CONTACT_RECORDED', JSON.stringify(details), req.session.adminId]
        );
        await client.query('COMMIT');
        res.json({ success: true, contact: { ...details, created_at: record.rows[0].created_at } });
    } catch (err) {
        if (client) await client.query('ROLLBACK').catch(() => {});
        next(err);
    } finally {
        if (client) client.release();
    }
});

// Generate the member self-check-in link for the currently active service.
// Keep this with the API routes, immediately before HTML page routing.
app.get('/api/events/active/token', requireAdminAPI, async (req, res) => {
    try {
        const activeEvent = await pool.query(
            "SELECT id, event_type, event_date FROM events WHERE status = 'Active' ORDER BY id DESC LIMIT 1"
        );

        if (activeEvent.rows.length === 0) {
            return res.status(404).json({ success: false, message: 'No active service is running.' });
        }
        if (!process.env.QR_SECRET) {
            console.error('QR_SECRET is not configured.');
            return res.status(500).json({ success: false, message: 'Check-in links are not configured.' });
        }

        const event = activeEvent.rows[0];
        const eventToken = createServiceQrToken(event.id, process.env.QR_SECRET);
        const baseUrl = (process.env.FRONTEND_URL || `${req.protocol}://${req.get('host')}`).replace(/\/$/, '');
        const signInUrl = `${baseUrl}/sign-in.html?token=${encodeURIComponent(eventToken)}`;
        const qrImage = await QRCode.toDataURL(signInUrl, {
            width: 440,
            margin: 2,
            color: { dark: '#0f172a', light: '#ffffff' }
        });

        res.json({
            success: true,
            event: { id: event.id, event_type: event.event_type, event_date: event.event_date },
            token: eventToken,
            url: signInUrl,
            qr_image: qrImage
        });
    } catch (err) {
        console.error('Active event token error:', err);
        res.status(500).json({ success: false, message: 'Failed to generate the check-in link.' });
    }
});

// Member self-service check-in. The event token grants access only to the
// event; the authenticated member session determines who is checked in.
app.post('/api/attendance/self-checkin', requireMemberAPI, [
    body('token').trim().notEmpty().withMessage('Check-in token is required.')
], checkValidation, async (req, res) => {
    try {
        if (!process.env.QR_SECRET) {
            return res.status(500).json({ success: false, message: 'Check-in links are not configured.' });
        }

        const verified = verifyServiceQrToken(req.body.token, process.env.QR_SECRET);
        if (!verified) return res.status(400).json({ success: false, message: 'Invalid check-in link.' });
        if (verified.expired) {
            return res.status(410).json({ success: false, message: 'This check-in code has expired. Scan the current service code.' });
        }

        const eventId = verified.eventId;
        const memberId = Number(req.session.memberId);
        const [receipt, member, event] = await Promise.all([
            attendanceService.record(eventId, memberId),
            pool.query('SELECT full_name FROM members WHERE id = $1', [memberId]),
            pool.query('SELECT event_type FROM events WHERE id = $1', [eventId])
        ]);
        res.json({
            success: true,
            message: `Welcome, ${member.rows[0]?.full_name || 'member'}! You are checked in for ${event.rows[0]?.event_type || 'the service'}.`,
            receipt: { member_name: member.rows[0]?.full_name, event_type: event.rows[0]?.event_type, check_in_time: receipt.check_in_time }
        });
    } catch (err) {
        if (err.code === 'ALREADY_CHECKED_IN') return res.status(409).json({ success: false, message: err.message });
        if (err.code === 'EVENT_CLOSED') return res.status(403).json({ success: false, message: err.message });
        console.error('Member self-check-in error:', err);
        res.status(500).json({ success: false, message: 'Unable to record your check-in. Please try again.' });
    }
});


// =========================================================================
// 8. HTML PAGE ROUTING
// =========================================================================
app.get('/admin.html', requireAdminPage, (req, res) => res.sendFile(path.join(__dirname, 'public', 'admin.html')));
app.get('/admin_management.html', requireAdminPage, (req, res) => res.sendFile(path.join(__dirname, 'public', 'admin_management.html')));
app.get('/add_member.html', requireAdminPage, (req, res) => res.sendFile(path.join(__dirname, 'public', 'add_member.html')));
app.get('/members_list.html', requireAdminPage, (req, res) => res.sendFile(path.join(__dirname, 'public', 'members_list.html')));
app.get('/projector.html', requireAdminPage, (req, res) => res.sendFile(path.join(__dirname, 'public', 'projector.html')));
app.get('/manual_checkin.html', requireAdminPage, (req, res) => res.sendFile(path.join(__dirname, 'public', 'manual_checkin.html')));
app.get('/followup.html', requireAdminPage, (req, res) => res.sendFile(path.join(__dirname, 'public', 'followup.html')));
app.get('/semesters.html', requireAdminPage, (req, res) => res.sendFile(path.join(__dirname, 'public', 'semesters.html')));
app.get('/member_dashboard.html', requireMemberPage, (req, res) => res.sendFile(path.join(__dirname, 'public', 'member_dashboard.html')));
app.get('/forget_password.html', (req, res) => res.sendFile(path.join(__dirname, 'public', 'forgot-password.html')));
app.get('/reset_password.html', (req, res) => res.sendFile(path.join(__dirname, 'public', 'reset-password.html')));

app.use(express.static('public'));

app.use((req, res) => {
    if (req.path.startsWith('/api/')) return res.status(404).json({ success: false, message: 'API route not found.' });
    res.status(404).send('Page not found.');
});

app.use((error, req, res, next) => {
    logger.error('http_request_error', {
        request_id: req.requestId,
        method: req.method,
        path: req.originalUrl,
        message: error.message,
        stack: error.stack
    });
    reportError(error, { request_id: req.requestId, path: req.originalUrl }).catch(() => {});
    if (res.headersSent) return next(error);
    res.status(500).json({ success: false, message: 'An unexpected server error occurred.' });
});

const PORT = process.env.PORT || 8000;
const server = app.listen(PORT, () => {
    logger.info('server_started', {
        port: PORT,
        url: `http://localhost:${PORT}`,
        environment: process.env.NODE_ENV || 'development'
    });
});

const expirationCheckTimer = setInterval(() => {
    closeExpiredServices().catch(error => {
        logger.error('attendance_expiration_check_failed', { message: error.message });
    });
}, 60 * 1000);
expirationCheckTimer.unref();
closeExpiredServices().catch(error => {
    logger.error('startup_attendance_expiration_check_failed', { message: error.message });
});

async function shutdown(signal) {
    logger.info('server_shutdown_started', { signal });
    server.close(async () => {
        await pool.end();
        process.exit(0);
    });
    setTimeout(() => process.exit(1), 10_000).unref();
}

process.once('SIGTERM', () => shutdown('SIGTERM'));
process.once('SIGINT', () => shutdown('SIGINT'));
process.on('unhandledRejection', error => {
    logger.error('unhandled_rejection', { message: error?.message, stack: error?.stack });
    reportError(error, { type: 'unhandledRejection' }).catch(() => {});
});
process.on('uncaughtException', error => {
    logger.error('uncaught_exception', { message: error.message, stack: error.stack });
    reportError(error, { type: 'uncaughtException' }).finally(() => shutdown('uncaughtException'));
});
