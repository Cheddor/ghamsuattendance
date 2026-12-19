# GSPro Attendance

GSPro Attendance is a Node.js/Express attendance system with separate admin and member experiences, QR-based check-in, manual check-in, attendance exports, follow-up workflows, and password recovery.

## Current project boundary

The application layer is implemented and can be started independently. PostgreSQL schema design, migrations, seed records, and production database provisioning are intentionally the next workstream; no database assumptions should be treated as finalized until that phase is complete.

## Requirements

- Node.js 22 or newer
- npm 10 or newer
- PostgreSQL for database-backed features (next phase)
- SMTP credentials for password recovery and follow-up email

## Local setup

```powershell
Copy-Item .env.example .env
npm ci
npm run check
npm test
npm start
```

The server listens on `http://localhost:8000` by default. Do not use placeholder values in `.env.example` outside local development. Keep `.env` private; it is ignored by Git.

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

For production, place the application behind TLS termination/reverse proxy, provide secrets through the platform secret manager, restrict database network access, configure SMTP, and set `NODE_ENV=production`. Database provisioning and migrations are intentionally deferred to the next phase.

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
