import fs from 'node:fs';
import { chromium } from 'playwright-core';

const CHROME_EXEC =
  '/home/will/.cache/ms-playwright/chromium_headless_shell-1255/chrome-headless-shell-linux64/chrome-headless-shell';
const BASE = process.env.LOCAL_BASE || 'http://127.0.0.1:8787';
const OUT_DIR = '/tmp/airxiv_screenshots';

fs.mkdirSync(OUT_DIR, { recursive: true });

async function main() {
  const browser = await chromium.launch({
    executablePath: CHROME_EXEC,
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox'],
  });

  // Desktop viewport
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();

  const desktopPages = [
    { path: '/', name: 'home.png' },
    { path: '/', name: 'home-full.png', fullPage: true },
    { path: '/list/cs.AI/recent?view=cards', name: 'list-cards.png' },
    { path: '/list/cs.AI/recent?view=table', name: 'list-table.png' },
    { path: '/search/?query=Attention&view=cards', name: 'search-cards.png' },
    { path: '/search/?query=Attention&view=table', name: 'search-table.png' },
    { path: '/abs/1706.03762', name: 'abs.png' },
    { path: '/login', name: 'login.png' },
    { path: '/search/advanced', name: 'search-advanced.png' },
  ];

  for (const p of desktopPages) {
    await page.goto(`${BASE}${p.path}`, { waitUntil: 'networkidle' });
    await page.screenshot({ path: `${OUT_DIR}/${p.name}`, fullPage: Boolean(p.fullPage) });
    console.log(`Saved ${OUT_DIR}/${p.name}`);
  }

  // Register a test user to capture /user and /submit wizard
  const uniq = `shot_${Date.now().toString(36).slice(-6)}`;
  await page.goto(`${BASE}/user/register`, { waitUntil: 'networkidle' });
  await page.fill('#email', `${uniq}@example.edu`);
  await page.fill('#username', uniq);
  await page.fill('#password', 'ShotPass123!');
  await page.fill('#_password', 'ShotPass123!');
  await page.fill('#first_name', 'Ada');
  await page.fill('#last_name', 'Lovelace');
  await page.fill('#affiliation', 'Open Science Lab');
  await page.click('button[type="submit"]');
  await page.waitForLoadState('networkidle');
  await page.screenshot({ path: `${OUT_DIR}/user.png`, fullPage: false });
  console.log(`Saved ${OUT_DIR}/user.png`);

  // Click Start New Submission to capture /submit wizard
  await page.click('form[action="/submit/new"] button[type="submit"]');
  await page.waitForLoadState('networkidle');
  await page.screenshot({ path: `${OUT_DIR}/submit.png`, fullPage: false });
  console.log(`Saved ${OUT_DIR}/submit.png`);

  // Mobile viewport
  const mCtx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const mPage = await mCtx.newPage();
  await mPage.goto(`${BASE}/`, { waitUntil: 'networkidle' });
  await mPage.screenshot({ path: `${OUT_DIR}/mobile-home.png`, fullPage: false });
  console.log(`Saved ${OUT_DIR}/mobile-home.png`);

  await browser.close();
}

main().catch((err) => {
  console.error('SCREENSHOT CAPTURE FAILED:', err);
  process.exit(1);
});
