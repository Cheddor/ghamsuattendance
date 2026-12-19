# GSPro Attendance

GSPro Attendance is a Node.js/Express attendance system with separate admin and member experiences, QR-based check-in, manual check-in, attendance exports, follow-up workflows, and password recovery.

## Current project boundary

The application layer and initial PostgreSQL migration are implemented. Production provisioning, backups, and integration testing remain environment-specific operational work.

## Requirements

- Node.js 22 or newer
- npm 10 or newer
- PostgreSQL 14 or newer for database-backed features
- SMTP credentials for password recovery and follow-up email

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
3. Verify the connection in DBeaver, then run `npm run db:migrate` from the project folder. This creates the tables and indexes; migrations are tracked in `schema_migrations` and are safe to run again.
4. For local testing only, set `SEED_MEMBER_EMAIL` and `SEED_MEMBER_PASSWORD` in `.env`, then run `npm run db:seed`.
5. Start the server and open `http://localhost:8000/health`. HTTP 200 means the database is connected; HTTP 503 means the application cannot reach PostgreSQL.

Do not run the seed command against production until you have deliberately chosen the account details. It upserts one member and replaces that member's password on each run.

## Verification commands

- `npm run check` validates JavaScript syntax in application modules.
- `npm test` runs HTTP smoke tests using Node's built-in test runner.
- `npm run verify` runs both checks.

The smoke tests cover application boot, public serving, and unauthenticated page protection. Database integration tests will be added after the schema and test database are established.

## Deployment

The included [Dockerfile](./Dockerfile) builds a production image using `npm ci --omit=dev` and runs as the non-root `node` user.

```powershell
docker build -t gspro-attendance .
docker run --env-file .env -p 8000:8000 gspro-attendance
```

For production, place the application behind TLS termination/reverse proxy, provide secrets through the platform secret manager, restrict database network access, configure SMTP, set `NODE_ENV=production`, and back up PostgreSQL before applying future migrations.

## Repository workflow

This project is now Git-ready. Recommended baseline workflow:

```powershell
git add .
git commit -m "Establish application foundation"
git branch -M main
```

Create the remote repository separately and add it with `git remote add origin <url>` before pushing.

## Important implementation notes

- `server.js` is currently the canonical HTTP application and owns the live auth/password-reset routes.
- `routes/auth.js` is retained as a consistent reusable router for future modularization, but is not mounted by the current server.
- Do not add a second authentication implementation or database model without consolidating the existing routes first.
