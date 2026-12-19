const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const root = path.join(__dirname, '..');
const jsFiles = ['server.js', 'config', 'middleware', 'routes', 'services', 'scripts', 'test', 'database']
    .flatMap(entry => {
        const target = path.join(root, entry);
        if (fs.statSync(target).isFile()) return [target];
        return walk(target).filter(file => file.endsWith('.js'));
    });

function walk(directory) {
    return fs.readdirSync(directory, { withFileTypes: true }).flatMap(item => {
        const file = path.join(directory, item.name);
        return item.isDirectory() ? walk(file) : [file];
    });
}

let failed = false;
for (const file of jsFiles) {
    const result = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
    if (result.status !== 0) {
        failed = true;
        process.stderr.write(result.stderr || `Syntax error in ${file}\n`);
    }
}

if (failed) process.exit(1);
console.log(`Static syntax check passed for ${jsFiles.length} JavaScript files.`);
