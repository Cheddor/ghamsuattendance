const { spawn } = require('node:child_process');

const child = spawn(process.execPath, ['--test', 'test/integration.test.js'], {
    stdio: 'inherit',
    env: { ...process.env, RUN_DB_TESTS: '1' }
});

child.on('exit', code => { process.exitCode = code ?? 1; });
