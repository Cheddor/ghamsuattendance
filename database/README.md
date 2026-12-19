# Database workstream

Database implementation is intentionally deferred to the next phase. Before adding SQL, confirm the domain model used by `server.js`: members, events, attendance, audit logs, follow-up/contact records, and the persistent session table.

The next database deliverable should include:

1. A versioned migration baseline.
2. A repeatable local/test database setup.
3. Non-production seed data with known test credentials.
4. Constraints and indexes for duplicate attendance and event status.
5. A rollback or recovery procedure.
6. Integration tests against a disposable PostgreSQL database.
