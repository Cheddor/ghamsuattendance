# Production launch checklist

## Required provider setup

- Configure the real domain DNS to the selected host and set `APP_DOMAIN`.
- Set `FRONTEND_URL` and `CORS_ORIGIN` to the exact HTTPS origin.
- Configure SMTP `EMAIL_USER` and `EMAIL_PASS`; use a provider app password or API relay credential, never a personal mailbox password.
- Set `ERROR_MONITORING_WEBHOOK_URL` to the chosen monitoring relay.
- Set a separate `METRICS_TOKEN` and restrict `/metrics` to the monitoring service where possible.
- Configure the external PostgreSQL connection and TLS policy.

## Backup drill

Schedule `deploy/backup-database.sh` with cron or `deploy/backup-database.ps1` with Windows Task Scheduler. Store the resulting files outside the application server, encrypt them at rest, retain multiple generations, and periodically restore one into a disposable database.

Example Linux schedule:

```text
0 2 * * * cd /opt/ghamsu && /bin/sh deploy/backup-database.sh >> /var/log/ghamsu-backup.log 2>&1
```

Restore drill (only against a disposable target database):

```text
RESTORE_CONFIRM=YES BACKUP_FILE=/secure/backups/attendance-2026-12-20.dump npm run db:restore
```

The restore command requires an explicit confirmation flag and uses `pg_restore --clean --if-exists --no-owner --exit-on-error`. Verify `/health`, the migration ledger, and representative application queries after the restore. Never point it at production without an approved recovery procedure.

## Monitoring

Use `/health` for readiness and `/metrics` with `Authorization: Bearer $METRICS_TOKEN` for request counters. Alert on non-200 health responses, elevated 5xx counts, backup failures, and low disk space.
