// Load data/papers.json (real arXiv mirrors) into a running AI-RXIV deployment.
//   INGEST_API_KEY=... node scripts/import-papers.mjs https://ai-rxiv.com
// Re-running is safe: existing papers are updated, not duplicated.
import { readFileSync } from 'node:fs';

const base = (process.argv[2] || 'http://localhost:8787').replace(/\/$/, '');
const key = process.env.INGEST_API_KEY;
if (!key) throw new Error('set INGEST_API_KEY');
const papers = JSON.parse(readFileSync(new URL('../data/papers.json', import.meta.url)));

let ok = 0;
for (let i = 0; i < papers.length; i += 50) {
  const res = await fetch(`${base}/api/v1/ingest/batch`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
    body: JSON.stringify({ allowOverwrite: true, papers: papers.slice(i, i + 50) }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`batch ${i}: ${res.status} ${JSON.stringify(body)}`);
  if (body.rejected?.length) console.warn('rejected:', body.rejected.join(' '));
  ok += Math.min(50, papers.length - i) - (body.rejected?.length ?? 0);
}
console.log(`imported ${ok}/${papers.length} papers into ${base}`);
