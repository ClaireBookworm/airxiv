import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const CHROME_EXEC =
  '/home/will/.cache/ms-playwright/chromium_headless_shell-1255/chrome-headless-shell-linux64/chrome-headless-shell';
const BASE = process.env.LOCAL_BASE || 'http://127.0.0.1:8787';

async function main() {
  const browser = await chromium.launch({
    executablePath: CHROME_EXEC,
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox'],
  });

  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();

  const consoleErrors = [];
  const failedRequests = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('response', (res) => {
    if (res.status() >= 400 && !res.url().includes('/nonexistent-404-test')) {
      failedRequests.push(`${res.status()} ${res.url()}`);
    }
  });

  // 1. Homepage + Cmd/Ctrl+K Search Overlay + Subject Search
  await page.goto(`${BASE}/`, { waitUntil: 'networkidle' });
  await page.click('#ds-search-toggle');
  await page.waitForSelector('#ds-search-overlay:not([hidden])');
  await page.fill('#ds-search-input', 'Attention');
  await page.press('#ds-search-input', 'Enter');
  await page.waitForLoadState('networkidle');
  assert.ok(page.url().includes('/search'), 'Header overlay search should navigate to /search');
  assert.ok((await page.textContent('body')).includes('Attention Is All You Need'), 'Search should find Attention Is All You Need');
  console.log('  [PASS] Header Search Overlay -> /search');

  // 2. Abstract page + BibTeX Modal + AI-RXIV Labs Tabs
  await page.goto(`${BASE}/abs/1706.03762`, { waitUntil: 'networkidle' });
  await page.click('#bib-cite-trigger');
  await page.waitForSelector('#bib-cite-modal:not([hidden])');
  const bibVal = await page.inputValue('#bib-cite-target');
  assert.ok(bibVal.includes('@misc{vaswani2017attention'), 'BibTeX modal must load real BibTeX');
  await page.click('.bib-modal-close');
  await page.click('#tab-label-five');
  assert.ok(await page.isChecked('#tabfive'), 'AI-RXIV Labs tab 5 should activate');
  console.log('  [PASS] Abstract page BibTeX modal + AI-RXIV Labs tabs');

  // 3. Catchup cascading Group -> Archive -> Category dropdowns
  await page.goto(`${BASE}/catchup`, { waitUntil: 'networkidle' });
  await page.selectOption('#group', 'grp_cs');
  const archOpts = await page.$$eval('#subject option', (els) => els.map((e) => e.value));
  assert.ok(archOpts.includes('cs'), 'Selecting Computer Science group must populate cs archive');
  const catOpts = await page.$$eval('#category option', (els) => els.map((e) => e.value));
  assert.ok(catOpts.includes('cs.AI') && catOpts.includes('cs.CL'), 'Selecting cs archive must populate cs.AI & cs.CL categories');
  console.log('  [PASS] Catchup cascading Group -> Archive -> Category dropdowns');

  // 4. Advanced Search dynamic "Add another term +" + Submit
  await page.goto(`${BASE}/search/advanced`, { waitUntil: 'networkidle' });
  await page.fill('#terms-0-term', 'Attention');
  await page.click('#add-term-btn');
  await page.fill('#terms-1-term', 'Vaswani');
  await page.selectOption('#terms-1-field', 'author');
  await page.click('#adv-search-form button.is-link');
  await page.waitForLoadState('networkidle');
  assert.ok((await page.textContent('body')).includes('Attention Is All You Need'), 'Multi-term advanced search should match');
  console.log('  [PASS] Advanced Search dynamic Add Term + Boolean query');

  // 5. Full Browser Registration -> User Dashboard -> Start Submission
  const uniq = `ui_${Date.now().toString(36).slice(-7)}`;
  await page.goto(`${BASE}/user/register`, { waitUntil: 'networkidle' });
  await page.fill('#email', `${uniq}@example.edu`);
  await page.fill('#username', uniq);
  await page.fill('#password', 'StrongUiPass123!');
  await page.fill('#_password', 'StrongUiPass123!');
  await page.fill('#first_name', 'Grace');
  await page.fill('#last_name', 'Hopper');
  await page.fill('#affiliation', 'Open Science Lab');
  await page.click('button[type="submit"]');
  await page.waitForLoadState('networkidle');
  assert.ok(page.url().includes('/user'), `Expected /user after register, got ${page.url()}`);
  assert.ok((await page.textContent('.ds-site-header-login')).includes(uniq), 'Header should show logged-in username');
  console.log(`  [PASS] Browser Register -> /user dashboard as ${uniq}`);

  // 6. Internal link crawl across key pages (verify 0 broken internal links)
  const pagesToCrawl = ['/', '/abs/1706.03762', '/list/cs.AI/recent', '/archive/cs', '/catchup', '/search/', '/search/advanced', '/about', '/help', '/status', '/user', '/submit'];
  const internalLinks = new Set();
  for (const p of pagesToCrawl) {
    await page.goto(`${BASE}${p}`, { waitUntil: 'networkidle' });
    const hrefs = await page.$$eval('a[href]', (els) => els.map((e) => e.getAttribute('href') || ''));
    for (const h of hrefs) {
      if (h.startsWith('/') && !h.startsWith('//') && h !== '/IgnoreMe' && h !== '/logout') {
        internalLinks.add(h.split('#')[0]);
      }
    }
  }
  const broken = [];
  for (const link of internalLinks) {
    const r = await page.request.get(`${BASE}${link}`, { maxRedirects: 5 });
    if (r.status() >= 400) {
      broken.push(`${r.status()} ${link}`);
    }
  }
  assert.equal(broken.length, 0, `Broken internal links found: ${broken.join(', ')}`);
  console.log(`  [PASS] Crawled ${internalLinks.size} unique internal links with 0 broken links`);

  assert.equal(consoleErrors.length, 0, `Console errors: ${consoleErrors.join('; ')}`);
  assert.equal(failedRequests.length, 0, `Failed HTTP requests: ${failedRequests.join('; ')}`);
  console.log('  [PASS] 0 browser console errors, 0 failed asset/API requests');

  await browser.close();
}

main().catch((err) => {
  console.error('UI CRAWL FAILED:', err);
  process.exit(1);
});
