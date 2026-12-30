# Database workstream

The database implementation matches the domain model used by `server.js`: members, events, attendance, audit logs, persistent sessions, database-backed administrators, password-reset tokens, and in-app notification delivery. Run migrations from the project root with `npm run db:migrate`.

Migration `003_owner_admin_notifications.sql` adds owner/approval state, admin audit actor/target IDs, member disable state, check-in method metadata, and notification/recipient tables. It is forward-only and idempotent. Existing databases assign Owner to `OWNER_EMAIL` when that admin exists, otherwise to the first admin by ID; `npm run db:seed` applies the configured owner assignment and keeps the selected Owner active and approved.

Set `OWNER_EMAIL` when the Owner login should differ from the first seeded `ADMIN_EMAIL`. If omitted, the migration prefers `kwofieraymond102@gmail.com` when present and otherwise marks the first existing admin as Owner. Admin accounts created in the administration UI remain disabled and unapproved until the Owner approves them.

The next database deliverable should include:

1. A repeatable local/test database setup in DBeaver or PostgreSQL tooling.
2. Non-production seed data with known test credentials via `npm run db:seed`.
3. Constraints and indexes for duplicate attendance and event status.
4. A rollback or recovery procedure for production operations.
5. Integration tests against a disposable PostgreSQL database.

The migration runner applies files in `database/migrations/` once and records each filename in `schema_migrations`. It does not delete or reset tables. Back up production before applying future migrations.
