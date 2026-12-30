/* global Headers, URL, fetch, AbortController, AbortSignal */
const assert = require('node:assert/strict');
const { after, before, describe, test } = require('node:test');
const { execFileSync, spawn } = require('node:child_process');
const crypto = require('node:crypto');
const path = require('node:path');
const { Pool } = require('pg');

require('dotenv').config();

const enabled = process.env.RUN_DB_TESTS === '1' && Boolean(process.env.TEST_DB_NAME);
const port = 19000 + Math.floor(Math.random() * 500);
const baseUrl = `http://127.0.0.1:${port}`;
const testMemberPassword = 'IntegrationMember123!';
const adminPassword = process.env.ADMIN_PASSWORD;

function waitForServer(child) {
    return new Promise((resolve, reject) => {
        let output = '';
        const timeout = setTimeout(() => reject(new Error(`Server did not start: ${output}`)), 15000);
        const onData = chunk => {
            output += chunk.toString();
            if (output.includes(`http://localhost:${port}`)) {
                clearTimeout(timeout);
                resolve();
            }
        };
        child.stdout.on('data', onData);
        child.stderr.on('data', onData);
        child.once('error', error => { clearTimeout(timeout); reject(error); });
        child.once('exit', code => {
            if (code !== null && code !== 0) {
                clearTimeout(timeout);
                reject(new Error(`Server exited with code ${code}: ${output}`));
            }
        });
    });
}

function client() {
    let cookies = new Map();
    const updateCookies = response => {
        const values = typeof response.headers.getSetCookie === 'function'
            ? response.headers.getSetCookie()
            : (response.headers.get('set-cookie') || '').split(/,(?=[^;]+=)/);
        values.forEach(value => {
            const pair = value.split(';', 1)[0];
            const separator = pair.indexOf('=');
            if (separator > 0) cookies.set(pair.slice(0, separator), pair.slice(separator + 1));
        });
    };
    const cookieHeader = () => [...cookies.entries()].map(([key, value]) => `${key}=${value}`).join('; ');
    const csrf = () => cookies.get('ghamsu_csrf') || '';

    return {
        async request(route, options = {}) {
            const method = (options.method || 'GET').toUpperCase();
            const headers = new Headers(options.headers || {});
            if (cookieHeader()) headers.set('cookie', cookieHeader());
            if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) headers.set('x-csrf-token', csrf());
            const response = await fetch(`${baseUrl}${route}`, { ...options, method, headers });
            updateCookies(response);
            return response;
        },
        async json(route, body, options = {}) {
            return this.request(route, {
                ...options,
                method: options.method || 'POST',
                headers: { 'content-type': 'application/json', ...(options.headers || {}) },
                body: JSON.stringify(body)
            });
        }
    };
}

describe('PostgreSQL-backed application workflow', { skip: !enabled }, () => {
    let server;
    let admin;
    let member;
    let eventId;
    let secondMemberId;
    let absenteeMemberId;
    let expiredEventId;
    let db;

    before(async () => {
        if (!adminPassword) throw new Error('ADMIN_PASSWORD must be available for integration tests.');
        const env = {
            ...process.env,
            DB_NAME: process.env.TEST_DB_NAME,
            NODE_ENV: 'test',
            TEST_SESSION_STORE: 'postgres',
            PORT: String(port),
            OWNER_EMAIL: process.env.ADMIN_EMAIL,
            SEED_MEMBER_NAME: 'Integration Seed Member',
            SEED_MEMBER_EMAIL: `seed-${Date.now()}@example.test`,
            SEED_MEMBER_PASSWORD: testMemberPassword,
            EMAIL_PROVIDER: 'test',
            // Keep dotenv from re-injecting the developer's production URL.
            DATABASE_URL: ''
        };
        execFileSync(process.execPath, [path.join('database', 'migrate.js')], { cwd: process.cwd(), env, stdio: 'inherit' });
        execFileSync(process.execPath, [path.join('database', 'seed.js')], { cwd: process.cwd(), env, stdio: 'inherit' });
        const setupPool = new Pool({
            host: env.DB_HOST,
            port: env.DB_PORT,
            database: process.env.TEST_DB_NAME,
            user: env.DB_USER,
            password: env.DB_PASSWORD
        });
        const expiredEvent = await setupPool.query(`
            INSERT INTO events (event_type, event_date, status)
            VALUES ('Expired Integration Service', (CURRENT_TIMESTAMP AT TIME ZONE 'Africa/Accra')::date - 1, 'Active')
            RETURNING id
        `);
        expiredEventId = expiredEvent.rows[0].id;
        await setupPool.end();
        server = spawn(process.execPath, ['server.js'], { cwd: process.cwd(), env, stdio: ['ignore', 'pipe', 'pipe'] });
        await waitForServer(server);
        db = new Pool({
            host: env.DB_HOST,
            port: env.DB_PORT,
            database: process.env.TEST_DB_NAME,
            user: env.DB_USER,
            password: env.DB_PASSWORD,
        });
    });

    after(() => { if (server && !server.killed) server.kill(); });

    test('covers authentication, attendance, exports, follow-up, and reset behavior', async () => {
        admin = client();
        member = client();
        await admin.request('/admin_login.html');
        await member.request('/register.html');

        const adminLogin = await admin.json('/api/admin-login', { email: process.env.ADMIN_EMAIL, password: adminPassword });
        assert.equal(adminLogin.status, 200);
        const adminIdentity = await admin.request('/api/admin/session');
        assert.equal((await adminIdentity.json()).admin.is_owner, true);
        const expiredEventState = await db.query('SELECT status, end_reason FROM events WHERE id = $1', [expiredEventId]);
        assert.equal(expiredEventState.rows[0].status, 'Closed');
        assert.equal(expiredEventState.rows[0].end_reason, 'automatic');
        const expiredNoticeResponse = await admin.request('/api/admin/notifications/inbox');
        const expiredNotices = await expiredNoticeResponse.json();
        const expiredNotice = expiredNotices.notifications.find(item => String(item.event_id) === String(expiredEventId));
        assert.ok(expiredNotice);
        assert.match(expiredNotice.body, /Expired Integration Service/);
        const expiredExport = await admin.request(`/api/events/${expiredEventId}/export`);
        assert.equal(expiredExport.status, 200);
        assert.match(expiredExport.headers.get('content-disposition') || '', /Expired_Integration_Service/);
        const trialEvent = await db.query(
            "SELECT event_date FROM events WHERE event_type = 'Trial Test Service' AND event_date = DATE '2026-12-30'"
        );
        assert.equal(trialEvent.rowCount, 1);

        const email = `member-${Date.now()}@example.test`;
        const registration = await member.json('/api/register', { full_name: 'Integration Member', email, password: testMemberPassword });
        assert.equal(registration.status, 200);
        const memberLogin = await member.json('/api/member-login', { email, password: testMemberPassword });
        assert.equal(memberLogin.status, 200);

        const secondEmail = `manual-${Date.now()}@example.test`;
        const second = await admin.json('/api/members', { full_name: 'Manual Check-In Member', email: secondEmail, password: testMemberPassword });
        assert.equal(second.status, 200);
        const secondBody = await second.json();
        secondMemberId = secondBody.member?.id || secondBody.id;
        if (!secondMemberId) {
            const members = await admin.request('/api/members');
            secondMemberId = (await members.json()).members.find(item => item.full_name === 'Manual Check-In Member').id;
        }
        const absentee = await admin.json('/api/members', { full_name: 'Absentee Member', email: `absentee-${Date.now()}@example.test`, password: testMemberPassword });
        assert.equal(absentee.status, 200);
        const membersAfter = await admin.request('/api/members');
        absenteeMemberId = (await membersAfter.json()).members.find(item => item.full_name === 'Absentee Member').id;

        const event = await admin.json('/api/events', { event_type: 'Integration Test Service', record_type: 'trial' });
        assert.equal(event.status, 200);
        eventId = (await event.json()).event.id;

        const tokenResponse = await admin.request('/api/events/active/token');
        assert.equal(tokenResponse.status, 200);
        const tokenData = await tokenResponse.json();
        assert.ok(tokenData.url);
        assert.ok(tokenData.qr_image);
        const token = new URL(tokenData.url).searchParams.get('token');
        const generatedQrResponse = await admin.request(`/api/qr-generate/${eventId}`);
        const generatedQr = await generatedQrResponse.json();
        assert.equal(generatedQrResponse.status, 200);
        assert.equal(generatedQr.token.split('.')[0], String(eventId));
        if (generatedQr.token.split('.')[1] === token.split('.')[1]) assert.equal(generatedQr.qrImage, tokenData.qr_image);

        const checkIn = await member.json('/api/attendance/self-checkin', { token });
        assert.equal(checkIn.status, 200);
        const duplicate = await member.json('/api/attendance/self-checkin', { token });
        assert.equal(duplicate.status, 409);

        const manual = await admin.json('/api/admin/attendance/manual', { member_id: secondMemberId });
        assert.equal(manual.status, 200);
        const active = await admin.request('/api/admin/active-service');
        assert.equal(active.status, 200);
        assert.equal((await active.json()).check_ins, 2);
        const rosterResponse = await admin.request('/api/admin/active-service/checkins');
        const roster = await rosterResponse.json();
        assert.equal(rosterResponse.status, 200);
        assert.equal(roster.total, 2);
        assert.ok(roster.checkins.some(record => record.method === 'manual' && record.manual_actor_email));

        const absenteeLogin = client();
        const savedAbsentee = await db.query('SELECT email FROM members WHERE id = $1', [absenteeMemberId]);
        const absenteeAuth = await absenteeLogin.json('/api/member-login', { email: savedAbsentee.rows[0].email, password: testMemberPassword });
        assert.equal(absenteeAuth.status, 200);
        const audiencePreview = await admin.request(`/api/admin/notifications/audience-count?audience=event_absent&event_id=${eventId}`);
        assert.ok((await audiencePreview.json()).count > 0);
        const notification = await admin.json('/api/admin/notifications', {
            title: 'Integration notice',
            body: 'A test notice for absent members.',
            audience: 'event_absent',
            event_id: eventId
        });
        assert.equal(notification.status, 201);
        const inbox = await absenteeLogin.request('/api/member/notifications');
        const inboxBody = await inbox.json();
        assert.equal(inbox.status, 200);
        assert.equal(inboxBody.unread_count, 1);
        const markRead = await absenteeLogin.json(`/api/member/notifications/${inboxBody.notifications[0].id}/read`, {});
        assert.equal(markRead.status, 200);
        assert.equal((await (await absenteeLogin.request('/api/member/notifications')).json()).unread_count, 0);

        const undoRecord = await db.query(
            "SELECT id FROM attendance WHERE event_id = $1 AND member_id = $2",
            [eventId, secondMemberId]
        );
        const undoResponse = await admin.json(`/api/admin/attendance/${undoRecord.rows[0].id}/correction`, { reason: 'Undo duplicate check-in test' });
        assert.equal(undoResponse.status, 200);
        const undoAudit = await db.query(
            "SELECT actor_admin_id FROM audit_logs WHERE action_type = 'ATTENDANCE_CORRECTED' AND details LIKE $1 ORDER BY id DESC LIMIT 1",
            [`%attendance record ${undoRecord.rows[0].id}%`]
        );
        assert.equal(String(undoAudit.rows[0].actor_admin_id), String((await (await admin.request('/api/admin/session')).json()).admin.id));
        const secondManual = await admin.json('/api/admin/attendance/manual', { member_id: secondMemberId });
        assert.equal(secondManual.status, 200);
        const duplicateManual = await admin.json('/api/admin/attendance/manual', { member_id: secondMemberId });
        assert.equal(duplicateManual.status, 409);

        const archivedMemberClient = client();
        assert.equal((await archivedMemberClient.json('/api/member-login', { email: secondEmail, password: testMemberPassword })).status, 200);
        const archived = await admin.json(`/api/admin/members/${secondMemberId}/status`, { is_active: false }, { method: 'PATCH' });
        assert.equal(archived.status, 200);
        assert.equal((await archivedMemberClient.request('/api/me')).status, 403);
        const suspendedMemberLogin = await client().json('/api/member-login', { email: secondEmail, password: testMemberPassword });
        assert.equal(suspendedMemberLogin.status, 404);
        await admin.json(`/api/admin/members/${secondMemberId}/status`, { is_active: true }, { method: 'PATCH' });
        const memberAccessToAdmin = await member.request('/api/admin/notifications');
        assert.equal(memberAccessToAdmin.status, 403);

        const eventExport = await admin.request(`/api/events/${eventId}/export`);
        assert.equal(eventExport.status, 200);
        assert.match(eventExport.headers.get('content-type') || '', /spreadsheet/);
        const filteredExport = await admin.request('/api/admin/attendance/export?event_type=Integration%20Test%20Service');
        assert.equal(filteredExport.status, 200);

        const contact = await admin.json('/api/followup/contact', { event_id: eventId, member_id: absenteeMemberId, outcome: 'contacted', contact_method: 'in_person', note: 'Integration test contact' });
        assert.equal(contact.status, 200);
        const followupQueueResponse = await admin.request('/api/admin/followup/queues?scope=trial');
        const followupQueue = await followupQueueResponse.json();
        assert.equal(followupQueueResponse.status, 200);
        assert.ok(followupQueue.members.some(person => String(person.id) === String(absenteeMemberId)));
        const bulkReminder = await admin.json('/api/admin/followup/bulk', {
            action: 'remind',
            member_ids: [absenteeMemberId],
            scope: 'trial',
            title: 'Hi {{name}}',
            template_body: 'You missed {{missed}} of {{total}} services.'
        });
        assert.equal(bulkReminder.status, 201);
        const memberInboxAfterReminder = await absenteeLogin.request('/api/member/notifications');
        const reminderInbox = await memberInboxAfterReminder.json();
        assert.ok(reminderInbox.notifications.some(item => item.title === 'Hi Absentee Member' && /missed/.test(item.body)));
        const timeline = await admin.request(`/api/admin/followup/members/${absenteeMemberId}?scope=trial`);
        assert.equal(timeline.status, 200);
        const statusUpdate = await admin.json(`/api/admin/followup/members/${absenteeMemberId}/contact`, {
            scope: 'trial',
            status: 'promised_to_attend',
            channel: 'phone',
            note: 'Integration timeline update'
        });
        assert.equal(statusUpdate.status, 201);
        const absentees = await admin.request('/api/attendance/absentees');
        assert.equal(absentees.status, 200);

        const forgotUnknown = await member.json('/api/forgot-password', { email: `missing-${Date.now()}@example.test` });
        assert.equal(forgotUnknown.status, 200);
        const forgotKnown = await member.json('/api/forgot-password', { email });
        assert.equal(forgotKnown.status, 200);
        assert.match((await forgotKnown.json()).message, /email delivery is paused/i);
        const resetToken = crypto.randomBytes(32).toString('hex');
        const resetHash = crypto.createHash('sha256').update(resetToken).digest('hex');
        const memberRecord = await db.query('SELECT id FROM members WHERE email = $1', [email]);
        const pausedRecoveryTokens = await db.query('SELECT id FROM password_reset_tokens WHERE member_id = $1 AND used_at IS NULL', [memberRecord.rows[0].id]);
        assert.equal(pausedRecoveryTokens.rowCount, 0);
        await db.query(
            "INSERT INTO password_reset_tokens (member_id, token_hash, expires_at) VALUES ($1, $2, CURRENT_TIMESTAMP + INTERVAL '15 minutes')",
            [memberRecord.rows[0].id, resetHash]
        );
        const validToken = await member.request(`/api/password-reset/validate?token=${resetToken}`);
        assert.equal(validToken.status, 200);
        const reset = await member.json('/api/reset-password', { token: resetToken, new_password: 'ResetMember123!' });
        assert.equal(reset.status, 200);
        assert.equal((await member.request('/api/me')).status, 403);
        const reusedReset = await member.json('/api/reset-password', { token: resetToken, new_password: testMemberPassword });
        assert.equal(reusedReset.status, 400);
        const oldPasswordClient = client();
        await oldPasswordClient.request('/member_login.html');
        const oldLogin = await oldPasswordClient.json('/api/member-login', { email, password: testMemberPassword });
        assert.equal(oldLogin.status, 401);
        const newPasswordClient = client();
        await newPasswordClient.request('/member_login.html');
        const newLogin = await newPasswordClient.json('/api/member-login', { email, password: 'ResetMember123!' });
        assert.equal(newLogin.status, 200);

        const expiredToken = crypto.randomBytes(32).toString('hex');
        const expiredHash = crypto.createHash('sha256').update(expiredToken).digest('hex');
        await db.query(
            "INSERT INTO password_reset_tokens (member_id, token_hash, expires_at) VALUES ($1, $2, CURRENT_TIMESTAMP - INTERVAL '1 minute')",
            [memberRecord.rows[0].id, expiredHash]
        );
        const expired = await member.request(`/api/password-reset/validate?token=${expiredToken}`);
        assert.equal(expired.status, 400);

        const ended = await admin.json(`/api/events/${eventId}/end`, {}, { method: 'POST' });
        assert.equal(ended.status, 200);
        const endedNoticeResponse = await admin.request('/api/admin/notifications/inbox');
        const endedNotices = await endedNoticeResponse.json();
        assert.ok(endedNotices.notifications.some(item => String(item.event_id) === String(eventId)));
        const ownerAuditResponse = await admin.request('/api/admin/owner/audit-logs?limit=100');
        const ownerAudit = await ownerAuditResponse.json();
        assert.equal(ownerAuditResponse.status, 200);
        assert.ok(ownerAudit.logs.some(log => log.action_type === 'EVENT_ENDED' && log.actor_email));
    });

    test('owner approval and role restrictions are enforced and audited', async () => {
        const owner = admin;
        const ownerSession = await owner.request('/api/admin/session');
        const ownerId = (await ownerSession.json()).admin.id;
        const email = `admin-${Date.now()}@example.test`;
        const created = await owner.json('/api/admin/accounts', { email, password: 'IntegrationAdmin123!' });
        assert.equal(created.status, 201);
        const createdBody = await created.json();
        const newAdmin = client();
        await newAdmin.request('/admin_login.html');
        const pendingLogin = await newAdmin.json('/api/admin-login', { email, password: 'IntegrationAdmin123!' });
        assert.equal(pendingLogin.status, 401);

        const approved = await owner.json(`/api/admin/accounts/${createdBody.account.id}/status`, { is_active: true, is_approved: true }, { method: 'PATCH' });
        assert.equal(approved.status, 200);
        const secondaryLogin = await newAdmin.json('/api/admin-login', { email, password: 'IntegrationAdmin123!' });
        assert.equal(secondaryLogin.status, 200);
        const forbiddenCreate = await newAdmin.json('/api/admin/accounts', { email: `blocked-${Date.now()}@example.test`, password: 'IntegrationAdmin123!' });
        assert.equal(forbiddenCreate.status, 403);

        const semesterDates = await db.query(`
            SELECT (CURRENT_TIMESTAMP AT TIME ZONE 'Africa/Accra')::date::text AS today,
                   ((CURRENT_TIMESTAMP AT TIME ZONE 'Africa/Accra')::date + 30)::text AS end_date
        `);
        const pending = await newAdmin.json('/api/admin/semesters', {
            label: `Integration Semester ${Date.now()}`,
            start_date: semesterDates.rows[0].today,
            end_date: semesterDates.rows[0].end_date
        });
        assert.equal(pending.status, 201);
        const pendingSemester = (await pending.json()).semester;
        assert.equal(pendingSemester.status, 'pending');
        const forbiddenApproval = await newAdmin.json(`/api/admin/semesters/${pendingSemester.id}/approve`, {}, { method: 'POST' });
        assert.equal(forbiddenApproval.status, 403);
        const ownerApproval = await owner.json(`/api/admin/semesters/${pendingSemester.id}/approve`, {}, { method: 'POST' });
        assert.equal(ownerApproval.status, 200);
        assert.equal((await ownerApproval.json()).semester.status, 'active');

        const noBucket = await owner.json('/api/events', { event_type: 'Semester Bucket Test' });
        assert.equal(noBucket.status, 400);
        const semesterEventResponse = await owner.json('/api/events', {
            event_type: 'Semester Bucket Test',
            record_type: 'semester',
            semester_id: pendingSemester.id
        });
        assert.equal(semesterEventResponse.status, 200);
        const semesterEvent = (await semesterEventResponse.json()).event;
        assert.equal(semesterEvent.record_type, 'semester');
        assert.equal(String(semesterEvent.semester_id), String(pendingSemester.id));
        const semesterAnalyticsResponse = await owner.request(`/api/admin/semesters/${pendingSemester.id}/analytics`);
        assert.equal(semesterAnalyticsResponse.status, 200);
        assert.equal((await semesterAnalyticsResponse.json()).analytics.totals.services, 1);
        const semesterEventEnd = await owner.json(`/api/events/${semesterEvent.id}/end`, {}, { method: 'POST' });
        assert.equal(semesterEventEnd.status, 200);
        const semesterExport = await owner.request(`/api/admin/semesters/${pendingSemester.id}/export.xlsx`);
        assert.equal(semesterExport.status, 200);
        assert.match(semesterExport.headers.get('content-type') || '', /spreadsheet/);

        const replacement = await owner.json('/api/admin/semesters', {
            label: `Replacement Semester ${Date.now()}`,
            start_date: semesterDates.rows[0].today,
            end_date: semesterDates.rows[0].end_date
        });
        const replacementSemester = (await replacement.json()).semester;
        const replacementApproval = await owner.json(`/api/admin/semesters/${replacementSemester.id}/approve`, {}, { method: 'POST' });
        assert.equal(replacementApproval.status, 200);
        const semesterStates = await db.query(
            "SELECT status, COUNT(*) FILTER (WHERE status = 'active')::int AS active_count FROM semesters WHERE id = ANY($1::bigint[]) GROUP BY status",
            [[pendingSemester.id, replacementSemester.id]]
        );
        assert.equal(semesterStates.rows.filter(row => row.status === 'active').reduce((count, row) => count + row.active_count, 0), 1);
        const priorNotice = await owner.request('/api/admin/notifications/inbox');
        assert.ok((await priorNotice.json()).notifications.some(item => String(item.semester_id) === String(pendingSemester.id)));
        const endedSemester = await owner.json(`/api/admin/semesters/${replacementSemester.id}/end`, { reason: 'integration test' }, { method: 'POST' });
        assert.equal(endedSemester.status, 200);
        const unavailableSemesterBucket = await owner.json('/api/events', {
            event_type: 'No Semester Bucket Test',
            record_type: 'semester',
            semester_id: replacementSemester.id
        });
        assert.equal(unavailableSemesterBucket.status, 409);
        const availableTrialBucket = await owner.json('/api/events', {
            event_type: 'Trial Bucket Test',
            record_type: 'trial'
        });
        assert.equal(availableTrialBucket.status, 200);
        const trialBucketEvent = (await availableTrialBucket.json()).event;
        assert.equal(trialBucketEvent.record_type, 'trial');
        assert.equal(trialBucketEvent.semester_id, null);
        await owner.json(`/api/events/${trialBucketEvent.id}/end`, {}, { method: 'POST' });

        const safeMemberEmail = `legitimate-${Date.now()}@example.test`;
        await db.query(
            "INSERT INTO members (full_name, email, password) VALUES ('Legitimate Test Fixture', $1, 'not-used')",
            [safeMemberEmail]
        );
        const deniedCleanup = await newAdmin.request('/api/admin/maintenance/cleanup/preview');
        assert.equal(deniedCleanup.status, 403);
        const cleanupPreviewResponse = await owner.request('/api/admin/maintenance/cleanup/preview');
        const cleanupPreview = await cleanupPreviewResponse.json();
        assert.equal(cleanupPreviewResponse.status, 200);
        assert.ok(cleanupPreview.candidate_ids.length > 0);
        assert.ok(!cleanupPreview.members.some(item => item.email === safeMemberEmail));
        const cleanup = await owner.json('/api/admin/maintenance/cleanup/apply', {
            candidate_ids: cleanupPreview.candidate_ids,
            confirm_count: cleanupPreview.candidate_count,
            confirmation: cleanupPreview.confirmation_phrase
        });
        assert.equal(cleanup.status, 200);
        assert.ok((await db.query('SELECT id FROM members WHERE email = $1', [safeMemberEmail])).rowCount);

        const selfSuspend = await owner.json(`/api/admin/accounts/${ownerId}/status`, { is_active: false }, { method: 'PATCH' });
        assert.equal(selfSuspend.status, 409);
        const selfRemove = await owner.request(`/api/admin/accounts/${ownerId}`, { method: 'DELETE' });
        assert.equal(selfRemove.status, 409);

        const adminId = createdBody.account.id;
        const promotion = await owner.json(`/api/admin/accounts/${adminId}/role`, { is_owner: true }, { method: 'PATCH' });
        assert.equal(promotion.status, 200);
        const demotion = await owner.json(`/api/admin/accounts/${adminId}/role`, { is_owner: false }, { method: 'PATCH' });
        assert.equal(demotion.status, 409);
        const audit = await db.query(
            "SELECT actor_admin_id, target_admin_id FROM audit_logs WHERE action_type = 'ADMIN_PROMOTED_OWNER' AND target_admin_id = $1",
            [adminId]
        );
        assert.equal(String(audit.rows[0].actor_admin_id), String(ownerId));
        assert.equal(String(audit.rows[0].target_admin_id), String(adminId));
    });

    after(async () => { if (db) await db.end(); });
});

