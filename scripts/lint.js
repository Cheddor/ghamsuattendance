const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const root = path.join(__dirname, '..');
const eslint = process.platform === 'win32' ? 'eslint.cmd' : 'eslint';
const localEslint = path.join(root, 'node_modules', '.bin', eslint);

if (fs.existsSync(localEslint)) {
    const result = spawnSync(localEslint, ['.'], { cwd: root, stdio: 'inherit' });
    process.exit(result.status ?? 1);
}

console.warn('ESLint is not installed locally; running the repository static quality checks instead.');
const result = spawnSync(process.execPath, [path.join(__dirname, 'quality.js')], { stdio: 'inherit' });
process.exit(result.status ?? 1);
