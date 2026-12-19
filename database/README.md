# Database workstream

The database implementation now matches the domain model used by `server.js`: members, events, attendance, audit logs, persistent sessions, database-backed administrators, and one-time password-reset tokens. Run migrations from the project root with `npm run db:migrate`.

The next database deliverable should include:

1. A repeatable local/test database setup in DBeaver or PostgreSQL tooling.
2. Non-production seed data with known test credentials via `npm run db:seed`.
3. Constraints and indexes for duplicate attendance and event status.
4. A rollback or recovery procedure for production operations.
5. Integration tests against a disposable PostgreSQL database.

The migration runner applies files in `database/migrations/` once and records each filename in `schema_migrations`. It does not delete or reset tables. Back up production before applying future migrations.
