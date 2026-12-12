import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { PNG } from 'pngjs';
import pixelmatch from 'pixelmatch';

const CHROME_EXEC =
  '/home/will/.cache/ms-playwright/chromium_headless_shell-1255/chrome-headless-shell-linux64/chrome-headless-shell';

const LOCAL_BASE = process.env.LOCAL_BASE || 'http://127.0.0.1:8787';
const LIVE_BASE = 'https://arxiv.org';
const OUT_DIR = process.env.OUT_DIR || '/tmp/arxiv_visual_diff';

fs.mkdirSync(OUT_DIR, { recursive: true });

const PAGES = [
  { name: 'home', path: '/', viewport: { width: 1440, height: 900 } },
  { name: 'home_mobile', path: '/', viewport: { width: 390, height: 844 } },
  { name: 'abs_1706', path: '/abs/1706.03762', viewport: { width: 1440, height: 900 } },
  { name: 'login', path: '/login', viewport: { width: 1440, height: 900 } },
  { name: 'list_cs_ai', path: '/list/cs.AI/recent', viewport: { width: 1440, height: 900 } },
  { name: 'search', path: '/search/?query=transformer&searchtype=all&source=header', viewport: { width: 1440, height: 900 } },
  { name: 'search_adv', path: '/search/advanced', viewport: { width: 1440, height: 900 } },
];

async function capture(browser, url, viewport, outFile) {
  const ctx = await browser.newContext({ viewport, deviceScaleFactor: 1 });
  const page = await ctx.newPage();
  await page.goto(url, { waitUntil: 'networkidle', timeout: 30000 }).catch(() => {});
  await page.evaluate(() => document.fonts.ready).catch(() => {});
  await page.waitForTimeout(300);
  await page.screenshot({ path: outFile, fullPage: false });
  await ctx.close();
}

function comparePngs(livePath, localPath, diffPath) {
  const img1 = PNG.sync.read(fs.readFileSync(livePath));
  const img2 = PNG.sync.read(fs.readFileSync(localPath));
  const width = Math.min(img1.width, img2.width);
  const height = Math.min(img1.height, img2.height);

  const crop = (img) => {
    if (img.width === width && img.height === height) return img.data;
    const out = Buffer.alloc(width * height * 4);
    for (let y = 0; y < height; y++) {
      img.data.copy(out, y * width * 4, y * img.width * 4, (y * img.width + width) * 4);
    }
    return out;
  };

  const diff = new PNG({ width, height });
  const numDiff = pixelmatch(crop(img1), crop(img2), diff.data, width, height, {
    threshold: 0.12,
  });
  fs.writeFileSync(diffPath, PNG.sync.write(diff));
  const pct = (numDiff / (width * height)) * 100;
  return { width, height, numDiff, pct };
}

async function main() {
  const browser = await chromium.launch({
    executablePath: CHROME_EXEC,
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox'],
  });

  const summary = [];
  for (const p of PAGES) {
    const liveFile = path.join(OUT_DIR, `${p.name}_live.png`);
    const localFile = path.join(OUT_DIR, `${p.name}_local.png`);
    const diffFile = path.join(OUT_DIR, `${p.name}_diff.png`);
    console.log(`Capturing ${p.name} (${p.path})...`);
    await Promise.all([
      capture(browser, LIVE_BASE + p.path, p.viewport, liveFile),
      capture(browser, LOCAL_BASE + p.path, p.viewport, localFile),
    ]);
    const res = comparePngs(liveFile, localFile, diffFile);
    summary.push({ name: p.name, path: p.path, diffPct: Number(res.pct.toFixed(2)), liveFile, localFile, diffFile });
    console.log(`  -> ${p.name}: ${res.pct.toFixed(2)}% pixel diff (${res.width}x${res.height})`);
  }

  await browser.close();
  fs.writeFileSync(path.join(OUT_DIR, 'summary.json'), JSON.stringify(summary, null, 2));
  console.log('\nSaved visual diff report to', OUT_DIR);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
