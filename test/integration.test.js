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
    let db;

    before(async () => {
        if (!adminPassword) throw new Error('ADMIN_PASSWORD must be available for integration tests.');
        const env = {
            ...process.env,
            DB_NAME: process.env.TEST_DB_NAME,
            NODE_ENV: 'test',
            PORT: String(port),
            SEED_MEMBER_NAME: 'Integration Seed Member',
            SEED_MEMBER_EMAIL: `seed-${Date.now()}@example.test`,
            SEED_MEMBER_PASSWORD: testMemberPassword,
            EMAIL_PROVIDER: 'test',
            // Keep dotenv from re-injecting the developer's production URL.
            DATABASE_URL: ''
        };
        execFileSync(process.execPath, [path.join('database', 'migrate.js')], { cwd: process.cwd(), env, stdio: 'inherit' });
        execFileSync(process.execPath, [path.join('database', 'seed.js')], { cwd: process.cwd(), env, stdio: 'inherit' });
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

        const email = `member-${Date.now()}@example.test`;
        const registration = await member.json('/api/register', { full_name: 'Integration Member', email, password: testMemberPassword });
        assert.equal(registration.status, 200);
        const memberLogin = await member.json('/api/member-login', { email, password: testMemberPassword });
        assert.equal(memberLogin.status, 200);

        const second = await admin.json('/api/members', { full_name: 'Manual Check-In Member', email: `manual-${Date.now()}@example.test`, password: testMemberPassword });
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

        const event = await admin.json('/api/events', { event_type: 'Integration Test Service' });
        assert.equal(event.status, 200);
        eventId = (await event.json()).event.id;

        const tokenResponse = await admin.request('/api/events/active/token');
        assert.equal(tokenResponse.status, 200);
        const tokenData = await tokenResponse.json();
        assert.ok(tokenData.url);
        assert.ok(tokenData.qr_image);
        const token = new URL(tokenData.url).searchParams.get('token');

        const checkIn = await member.json('/api/attendance/self-checkin', { token });
        assert.equal(checkIn.status, 200);
        const duplicate = await member.json('/api/attendance/self-checkin', { token });
        assert.equal(duplicate.status, 409);

        const manual = await admin.json('/api/admin/attendance/manual', { member_id: secondMemberId });
        assert.equal(manual.status, 200);
        const active = await admin.request('/api/admin/active-service');
        assert.equal(active.status, 200);
        assert.equal((await active.json()).check_ins, 2);

        const eventExport = await admin.request(`/api/events/${eventId}/export`);
        assert.equal(eventExport.status, 200);
        assert.match(eventExport.headers.get('content-type') || '', /spreadsheet/);
        const filteredExport = await admin.request('/api/admin/attendance/export?event_type=Integration%20Test%20Service');
        assert.equal(filteredExport.status, 200);

        const contact = await admin.json('/api/followup/contact', { event_id: eventId, member_id: absenteeMemberId, outcome: 'contacted', contact_method: 'in_person', note: 'Integration test contact' });
        assert.equal(contact.status, 200);
        const absentees = await admin.request('/api/attendance/absentees');
        assert.equal(absentees.status, 200);

        const forgotUnknown = await member.json('/api/forgot-password', { email: `missing-${Date.now()}@example.test` });
        assert.equal(forgotUnknown.status, 200);
        const forgotKnown = await member.json('/api/forgot-password', { email });
        assert.equal(forgotKnown.status, 200);
        assert.match((await forgotKnown.json()).message, /If that email is registered/);
        const resetToken = crypto.randomBytes(32).toString('hex');
        const resetHash = crypto.createHash('sha256').update(resetToken).digest('hex');
        const memberRecord = await db.query('SELECT id FROM members WHERE email = $1', [email]);
        await db.query(
            "INSERT INTO password_reset_tokens (member_id, token_hash, expires_at) VALUES ($1, $2, CURRENT_TIMESTAMP + INTERVAL '15 minutes')",
            [memberRecord.rows[0].id, resetHash]
        );
        const validToken = await member.request(`/api/password-reset/validate?token=${resetToken}`);
        assert.equal(validToken.status, 200);
        const reset = await member.json('/api/reset-password', { token: resetToken, new_password: 'ResetMember123!' });
        assert.equal(reset.status, 200);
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
    });

    after(async () => { if (db) await db.end(); });
});

