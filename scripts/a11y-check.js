const fs = require('fs');
const path = require('path');

const publicDir = path.join(__dirname, '..', 'public');
const pages = fs.readdirSync(publicDir).filter(file => file.endsWith('.html'));
const failures = [];

for (const page of pages) {
    const html = fs.readFileSync(path.join(publicDir, page), 'utf8');
    if (!/<html[^>]+\blang=["'][^"']+["']/i.test(html)) failures.push(`${page}: missing html lang`);
    if (!/<meta[^>]+name=["']viewport["']/i.test(html)) failures.push(`${page}: missing viewport`);
    if (!/<title>[^<]+<\/title>/i.test(html)) failures.push(`${page}: missing title`);
    if (/\sonclick\s*=/i.test(html)) failures.push(`${page}: inline onclick handler`);
    for (const image of html.matchAll(/<img\b[^>]*>/gi)) {
        if (!/\balt=["'][^"']*["']/i.test(image[0])) failures.push(`${page}: image missing alt`);
    }
}

if (failures.length) {
    console.error(failures.join('\n'));
    process.exit(1);
}
console.log(`Accessibility smoke checks passed for ${pages.length} HTML pages.`);
