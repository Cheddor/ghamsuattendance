const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const required = ['DB_HOST', 'DB_PORT', 'DB_NAME', 'DB_USER', 'DB_PASSWORD'];
const missing = required.filter(key => !process.env[key]);
if (missing.length) throw new Error(`Missing database backup variables: ${missing.join(', ')}`);

const backupDirectory = path.resolve(process.env.BACKUP_DIR || path.join(__dirname, '..', 'backups'));
fs.mkdirSync(backupDirectory, { recursive: true });
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const output = path.join(backupDirectory, `${process.env.DB_NAME}-${stamp}.dump`);
const pgDump = process.env.PG_DUMP_PATH || 'pg_dump';
const child = spawn(pgDump, ['--format=custom', '--no-owner', '--file', output, '--host', process.env.DB_HOST, '--port', process.env.DB_PORT, '--username', process.env.DB_USER, process.env.DB_NAME], {
    env: { ...process.env, PGPASSWORD: process.env.DB_PASSWORD },
    stdio: 'inherit'
});
child.once('error', error => { console.error(`pg_dump could not start: ${error.message}`); process.exit(1); });
child.once('exit', code => {
    if (code !== 0) return process.exit(code || 1);
    const retentionDays = Number(process.env.BACKUP_RETENTION_DAYS || 30);
    const cutoff = Date.now() - retentionDays * 86400000;
    for (const file of fs.readdirSync(backupDirectory)) {
        const target = path.join(backupDirectory, file);
        if (file.endsWith('.dump') && fs.statSync(target).mtimeMs < cutoff) fs.unlinkSync(target);
    }
    console.log(`Database backup created: ${output}`);
});
