import puppeteer, { type BrowserWorker, type Page, type JSHandle } from '@cloudflare/puppeteer';
import { Buffer } from 'node:buffer';

export const MAX_PDF = 16 * 1024 * 1024;

// SciScape's /pdf endpoint is an HTML viewer. Wait for the verified download
// produced by its paper worker. Printing the page would capture the viewer shell.
export async function readSciScapeDownload(page: Page, digest: string): Promise<Uint8Array> {
  if (!/^[0-9a-f]{64}$/.test(digest)) throw new Error('Invalid SCI digest');
  const url = 'https://sciscape.io/pdf/' + digest;
  // The viewer exposes a local blob download. Keep the corresponding Blob
  // when created so no second network request or CSP exception is needed.
  await page.evaluateOnNewDocument(`{
    const create = URL.createObjectURL.bind(URL);
    URL.createObjectURL = (blob) => {
      const href = create(blob);
      if (blob.type === 'application/pdf') window.paperDownload = { href, blob };
      return href;
    };
  }`);
  const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
  if (!response?.ok() || response.url() !== url) throw new Error('SciScape publication unavailable');
  const identity = await page.evaluate(`JSON.parse(document.body.dataset.paper).context`) as {
    digest: string; revoked: boolean;
  };
  if (identity.digest !== digest || identity.revoked !== false) throw new Error('Invalid publication context');
  await page.waitForSelector(`#paper-download[download="${digest}.pdf"][href^="blob:https://sciscape.io/"]`, {
    timeout: 75000,
  });
  // The viewer shortens the address bar after opening the full digest.
  if (new URL(page.url()).origin !== 'https://sciscape.io') throw new Error('Unexpected viewer origin');
  const pdf = await page.evaluateHandle(`window.paperDownload?.href === document.getElementById("paper-download").href
    ? window.paperDownload.blob : null`) as JSHandle<Blob>;
  const size = await pdf.evaluate((blob: Blob) => blob?.type === 'application/pdf' ? blob.size : 0);
  if (!size || size > MAX_PDF) throw new Error('Invalid PDF download size');
  const bytes = Buffer.alloc(size);
  // Bound each DevTools response, including for image-heavy papers.
  const step = 256 * 1024;
  for (let offset = 0; offset < size; offset += step) {
    const encoded = await pdf.evaluate(async (blob: Blob, [start, length]: number[]) => {
      const data = new Uint8Array(await blob.slice(start, start + length).arrayBuffer());
      let text = '';
      for (let i = 0; i < data.length; i += 8192) text += String.fromCharCode(...data.subarray(i, i + 8192));
      return btoa(text);
    }, [offset, step]);
    if (bytes.write(encoded, offset, 'base64') !== Math.min(step, size - offset)) throw new Error('Incomplete PDF');
  }
  return bytes;
}

export async function renderSciScape(binding: BrowserWorker, digest: string) {
  const browser = await puppeteer.launch(binding);
  try {
    return await readSciScapeDownload(await browser.newPage(), digest);
  } finally {
    await browser.close();
  }
}
