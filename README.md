# GSPro Attendance

GHAMSU UPSA LOCAL Attendance is a Node.js/Express attendance system with separate admin and member experiences, QR-based check-in, manual check-in, attendance exports, semester analytics, and in-app member follow-up.

## Current project boundary

The application layer, security migrations, and opt-in PostgreSQL integration suite are implemented. Production provisioning and backups remain environment-specific operational work.

## Requirements

- Node.js 22 or newer
- npm 10 or newer
- PostgreSQL 14 or newer for database-backed features
- Optional email credentials; email delivery is currently paused

## Local setup

```powershell
Copy-Item .env.example .env
npm ci
npm run db:migrate
npm run check
npm test
npm start
```

The server listens on `http://localhost:8000` by default. Do not use placeholder values in `.env.example` outside local development. Keep `.env` private; it is ignored by Git.

## DBeaver and PostgreSQL first setup

1. Install PostgreSQL and create a dedicated database, for example `attendance`.
2. In DBeaver, create a PostgreSQL connection using the host, port, database, username, and password from `.env`.
3. Verify the connection in DBeaver, then run `npm run db:migrate` from the project folder. This creates the tables and indexes; migrations are tracked in `schema_migrations` and are safe to run again. Migration `005_semesters_analytics_followup.sql` adds semesters, attendance buckets, and follow-up records; `006_followup_history_backfill.sql` imports legacy contact history.
4. For local testing only, set `SEED_MEMBER_EMAIL` and `SEED_MEMBER_PASSWORD` in `.env`, then run `npm run db:seed`. This creates the database-backed administrator from `ADMIN_EMAIL` and `ADMIN_PASSWORD`; optionally set `OWNER_EMAIL` to select a separate Owner login (it uses `ADMIN_PASSWORD` when first seeded).
5. Start the server and open `http://localhost:8000/health`. HTTP 200 means the database is connected; HTTP 503 means the application cannot reach PostgreSQL.

Do not run the seed command against production until you have deliberately chosen the account details. It upserts one member and replaces that member's password on each run.

## Verification commands

- `npm run check` validates JavaScript syntax in application modules.
- `npm test` runs HTTP smoke tests using Node's built-in test runner.
- `npm run verify` runs both checks.
- `npm run test:integration` runs the PostgreSQL-backed end-to-end workflow against the disposable database named by `TEST_DB_NAME`.
- `npm run test:e2e` runs Playwright browser smoke tests for public rendering and protected-page redirects.
- `node scripts/backup-database.js` creates a retained PostgreSQL custom-format backup; see [deploy/PRODUCTION_CHECKLIST.md](./deploy/PRODUCTION_CHECKLIST.md) for scheduling and restore requirements.
- `npm run db:restore` performs a guarded custom-format restore; set `RESTORE_CONFIRM=YES` and target a disposable database only.
- `/metrics` exposes protected request counters when `METRICS_TOKEN` is configured.
- `/admin_management.html` provides audit logs and Owner-only admin approval, suspension, promotion, and removal controls. If `OWNER_EMAIL` is omitted, the first admin is Owner (or the configured fallback address when already present).
- `/semesters.html` provides semester creation and Owner approval, semester overview/analytics, workbook downloads, Trial Attendance Records, and an Owner-only dry-run/apply cleanup workflow.
- `/followup.html` provides attendance-risk queues, member timelines, in-app reminder templates, bulk contact actions, and Owner follow-up activity reporting.
- New admin APIs are mounted under `/api/admin/semesters`, `/api/admin/followup`, and `/api/admin/maintenance/cleanup`. Starting a service requires an explicit `record_type` (`semester` or `trial`); semester services also require an active `semester_id`.

The smoke tests cover application boot, public serving, and unauthenticated page protection. Unit tests cover the Accra semester cutoff and data-derived analytics. The integration suite covers authentication, registration, events, QR self-check-in, duplicate prevention, manual check-in, exports, follow-up contacts, password-reset validation, and event closure. It is opt-in so a normal local test run never mutates a database.

Operational backup and monitoring instructions are in [deploy/PRODUCTION_CHECKLIST.md](./deploy/PRODUCTION_CHECKLIST.md). Scheduled GitHub backups require the PostgreSQL secrets listed in [.github/workflows/database-backup.yml](./.github/workflows/database-backup.yml).

To run it safely, create a disposable PostgreSQL database named in `TEST_DB_NAME`, then run `npm run test:integration`. The suite applies migrations and seed data to that database; never point it at production.

## Deployment

The supported hosted deployment is the Render blueprint in [render.yaml](./render.yaml). It provisions a managed Render PostgreSQL database, injects its private connection string, uses HTTPS, deploy-on-push, and `/health` integration. The self-hosted Docker/Caddy option is documented in [deploy/README.md](./deploy/README.md) and still expects an externally managed PostgreSQL instance.

The included [Dockerfile](./Dockerfile) builds a production image using `npm ci --omit=dev`, includes a container health check, and runs as the non-root `node` user.

```powershell
docker build -t gspro-attendance .
docker run --env-file .env -p 8000:8000 gspro-attendance
```

For production, place the application behind TLS termination/reverse proxy, provide secrets through the platform secret manager, restrict database network access, set `NODE_ENV=production`, and back up PostgreSQL before applying future migrations.

### Email delivery (paused)

No external email delivery is performed. `BREVO_API_KEY` and `EMAIL_FROM` are optional; if either is missing, the server logs a warning and continues starting normally. Email credentials do not activate delivery. Absentee reminders use the in-app notifications system; password-recovery requests retain a generic response while email delivery is paused.

Password reset tokens, when issued through a controlled reset flow, remain random, stored only as SHA-256 hashes, expire after 15 minutes, and are single-use.

## Repository workflow

This project is now Git-ready. Recommended baseline workflow:

```powershell
git add .
git commit -m "Establish application foundation"
git branch -M main
```

Create the remote repository separately and add it with `git remote add origin <url>` before pushing.

## Quality and CI

- `npm run verify` runs syntax/static checks, accessibility smoke checks, and the HTTP test suite.
- `npm run lint` uses the local ESLint installation when present and otherwise runs the safe built-in static checks.
- `npm run format:check` uses local Prettier when present; GitHub Actions runs the pinned ESLint and Prettier checks explicitly.
- `npm run verify:ci` adds the local dependency audit gate.
- [.github/workflows/ci.yml](./.github/workflows/ci.yml) runs verification, linting, formatting, audit, and a production Docker build on every push and pull request.

## Important implementation notes

- `server.js` is currently the canonical HTTP application and owns the live auth/password-reset routes.
- Authentication has one live implementation in `server.js`; the former unused duplicate auth router was removed so it cannot drift from the active database-backed flow.
- Do not add a second authentication implementation or database model without consolidating the existing routes first.
