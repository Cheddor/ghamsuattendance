const assert = require('node:assert/strict');
const { after, before, test } = require('node:test');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const port = 18000 + Math.floor(Math.random() * 1000);
const baseUrl = `http://127.0.0.1:${port}`;
let server;

function waitForServer(child) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('Server did not start within 10 seconds')), 10000);
    let output = '';
    const onData = (chunk) => {
      output += chunk.toString();
      if (output.includes(`http://localhost:${port}`)) {
        clearTimeout(timeout);
        resolve();
      }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.once('error', (error) => { clearTimeout(timeout); reject(error); });
    child.once('exit', (code) => {
      if (code !== null && code !== 0) {
        clearTimeout(timeout);
        reject(new Error(`Server exited with code ${code}: ${output}`));
      }
    });
  });
}

before(async () => {
  server = spawn(process.execPath, ['server.js'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PORT: String(port),
      NODE_ENV: 'test',
      TEST_SESSION_STORE: 'memory',
      SESSION_SECRET: 'smoke-test-session-secret',
      ADMIN_PASSWORD: 'SmokeAdmin123!',
      ADMIN_EMAIL: 'smoke-admin@example.test',
      EMAIL_USER: 'smoke@example.test',
      EMAIL_PASS: 'smoke-test-password',
      QR_SECRET: 'smoke-test-qr-secret',
      DATABASE_URL: 'postgres://test:test@127.0.0.1:5432/test'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  await waitForServer(server);
});

after(() => { if (server && !server.killed) server.kill(); });

test('serves the public landing page', async () => {
  const response = await fetch(`${baseUrl}/`);
  assert.equal(response.status, 200);
  assert.match(await response.text(), /GSPro|Attendance|Welcome/i);
});

test('protects the admin dashboard', async () => {
  const response = await fetch(`${baseUrl}/admin.html`, { redirect: 'manual' });
  assert.equal(response.status, 302);
  assert.equal(response.headers.get('location'), '/admin_login.html');
});

test('protects the member dashboard', async () => {
  const response = await fetch(`${baseUrl}/member_dashboard.html`, { redirect: 'manual' });
  assert.equal(response.status, 302);
  assert.equal(response.headers.get('location'), '/member_login.html');
});

test('member dashboard has no attendance-link input', () => {
  const dashboard = fs.readFileSync(path.join(process.cwd(), 'public', 'member_dashboard.html'), 'utf8');
  assert.doesNotMatch(dashboard, /checkinLinkForm|id=["']checkinLink["']/i);
  assert.match(dashboard, /notificationsToggle/);
});

test('main pages use the GHAMSU UPSA LOCAL brand consistently', () => {
  const publicDir = path.join(process.cwd(), 'public');
  const pages = [
    'index.html', 'admin_login.html', 'admin.html', 'admin_management.html',
    'member_login.html', 'register.html', 'member_dashboard.html', 'sign-in.html',
    'forgot-password.html', 'reset-password.html', 'projector.html', 'semesters.html', 'followup.html'
  ];
  for (const page of pages) {
    const html = fs.readFileSync(path.join(publicDir, page), 'utf8');
    assert.match(html, /GHAMSU UPSA LOCAL/, page);
  }
});

test('admin notification submission safely captures and resets its form', () => {
  const dashboard = fs.readFileSync(path.join(process.cwd(), 'public', 'admin.html'), 'utf8');
  assert.match(dashboard, /const form = event\.currentTarget/);
  assert.match(dashboard, /if \(typeof form\.reset === 'function'\) form\.reset\(\)/);
  assert.match(dashboard, /finally \{\s*if \(sendButton\) sendButton\.disabled = false;/);
  assert.doesNotMatch(dashboard, /event\.currentTarget\.reset\(\)/);
});

test('service creation requires an explicit semester or trial bucket', () => {
  const dashboard = fs.readFileSync(path.join(process.cwd(), 'public', 'admin.html'), 'utf8');
  const server = fs.readFileSync(path.join(process.cwd(), 'server.js'), 'utf8');
  assert.match(dashboard, /id="attendanceBucket" required/);
  assert.match(dashboard, /record_type:\s*recordType/);
  assert.match(server, /body\('record_type'\)\.isIn\(\['semester', 'trial'\]\)/);
});

test('semester portal provides analytics and trial record views', () => {
  const portal = fs.readFileSync(path.join(process.cwd(), 'public', 'semesters.html'), 'utf8');
  assert.match(portal, /GHAMSU UPSA LOCAL/);
  assert.match(portal, /Professional analyst summary/);
  assert.match(portal, /Trial Attendance Records/);
  assert.match(portal, /cleanup\/preview/);
});

test('follow-up page includes risk queues, timeline, and in-app reminders', () => {
  const followup = fs.readFileSync(path.join(process.cwd(), 'public', 'followup.html'), 'utf8');
  assert.match(followup, /missed_3plus/);
  assert.match(followup, /Member follow-up timeline/);
  assert.match(followup, /personalized in-app reminders/i);
  assert.match(followup, /ownerActivity/);
});

test('new inline dashboard scripts parse without browser syntax errors', () => {
  for (const page of ['admin.html', 'semesters.html', 'followup.html']) {
    const html = fs.readFileSync(path.join(process.cwd(), 'public', page), 'utf8');
    const scripts = [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)];
    for (const script of scripts) new vm.Script(script[1], { filename: page });
  }
});

test('migration seeds the dated trial service and admin export notifications', () => {
  const migration = fs.readFileSync(path.join(process.cwd(), 'database', 'migrations', '004_service_exports_and_admin_notifications.sql'), 'utf8');
  assert.match(migration, /Trial Test Service/);
  assert.match(migration, /2026-12-30/);
  assert.match(migration, /CREATE TABLE IF NOT EXISTS admin_notifications/);
  assert.match(migration, /CREATE TABLE IF NOT EXISTS admin_notification_recipients/);
});

test('semester migration creates one-active-semester and follow-up constraints', () => {
  const migration = fs.readFileSync(path.join(process.cwd(), 'database', 'migrations', '005_semesters_analytics_followup.sql'), 'utf8');
  assert.match(migration, /semesters_one_active_idx/);
  assert.match(migration, /record_type VARCHAR\(20\) NOT NULL DEFAULT 'trial'/);
  assert.match(migration, /CREATE TABLE IF NOT EXISTS follow_up_contacts/);
});

test('reports database health without exposing credentials', async () => {
  const response = await fetch(`${baseUrl}/health`);
  assert.ok([200, 503].includes(response.status));
  const body = await response.json();
  assert.equal(typeof body.ok, 'boolean');
  assert.ok(['connected', 'unavailable'].includes(body.database));
  assert.equal(Object.prototype.hasOwnProperty.call(body, 'password'), false);
});

test('frontend pages use local assets only', () => {
  const publicDir = path.join(process.cwd(), 'public');
  const pages = fs.readdirSync(publicDir).filter(file => file.endsWith('.html'));
  for (const page of pages) {
    const html = fs.readFileSync(path.join(publicDir, page), 'utf8');
    assert.doesNotMatch(html, /https:\/\/(cdn\.tailwindcss\.com|cdnjs\.cloudflare\.com|unpkg\.com)/i, page);
    if (page === 'index.html') assert.match(html, /\/landing\.css/);
    else assert.match(html, /\/app\.css/);
    assert.doesNotMatch(html, /<[^>]+\s+onclick\s*=/i, page);
  }
});
