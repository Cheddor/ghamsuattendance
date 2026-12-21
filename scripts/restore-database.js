const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const required = ['DB_HOST', 'DB_PORT', 'DB_NAME', 'DB_USER', 'DB_PASSWORD', 'BACKUP_FILE'];
const missing = required.filter(key => !process.env[key]);
if (missing.length) throw new Error(`Missing database restore variables: ${missing.join(', ')}`);
if (process.env.RESTORE_CONFIRM !== 'YES') {
    throw new Error('Restore is destructive. Set RESTORE_CONFIRM=YES after verifying the target database and backup file.');
}

const backupFile = path.resolve(process.env.BACKUP_FILE);
if (!fs.existsSync(backupFile) || !fs.statSync(backupFile).isFile()) {
    throw new Error(`Backup file was not found: ${backupFile}`);
}

const pgRestore = process.env.PG_RESTORE_PATH || 'pg_restore';
const args = [
    '--clean', '--if-exists', '--no-owner', '--exit-on-error',
    '--host', process.env.DB_HOST,
    '--port', process.env.DB_PORT,
    '--username', process.env.DB_USER,
    '--dbname', process.env.DB_NAME,
    backupFile,
];

const child = spawn(pgRestore, args, {
    env: { ...process.env, PGPASSWORD: process.env.DB_PASSWORD },
    stdio: 'inherit',
});
child.once('error', error => {
    console.error(`pg_restore could not start: ${error.message}`);
    process.exit(1);
});
child.once('exit', code => { process.exitCode = code ?? 1; });
