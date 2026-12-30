const { test, expect } = require('playwright/test');

test('landing page is usable without a CDN', async ({ page }) => {
    await page.goto('/');
    await expect(page).toHaveTitle(/GHAMSU UPSA LOCAL/i);
    await expect(page.getByRole('link', { name: /log in/i })).toBeVisible();
    await expect(page.locator('link[href*="cdn."]')).toHaveCount(0);
});

test('protected pages redirect to the relevant login page', async ({ page }) => {
    await page.goto('/admin.html');
    await expect(page).toHaveURL(/admin_login\.html/);
    await page.goto('/semesters.html');
    await expect(page).toHaveURL(/admin_login\.html/);
    await page.goto('/member_dashboard.html');
    await expect(page).toHaveURL(/member_login\.html/);
});
