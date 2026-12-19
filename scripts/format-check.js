const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const root = path.join(__dirname, '..');
const prettier = process.platform === 'win32' ? 'prettier.cmd' : 'prettier';
const localPrettier = path.join(root, 'node_modules', '.bin', prettier);
const targets = ['*.js', 'config/**/*.js', 'middleware/**/*.js', 'routes/**/*.js', 'services/**/*.js', 'scripts/**/*.js', 'test/**/*.js', 'database/**/*.js'];

if (fs.existsSync(localPrettier)) {
    const result = spawnSync(localPrettier, ['--check', ...targets], { cwd: root, stdio: 'inherit' });
    process.exit(result.status ?? 1);
}

console.warn('Prettier is not installed locally; format configuration is present and CI runs the full check.');
process.exit(0);
