// Only the single-page template produced by AI-RXIV's historical importer.
// Stage a verified copy under a fresh content-addressed key. Never overwrite a manuscript.
import { createHash } from 'node:crypto';
import { repairArchivalPdf } from '../src/lib/archival-pdf.ts';
import { createR2PresignedUrl } from '../src/lib/r2-presign.ts';

const sha = (data) => createHash('sha256').update(data).digest('hex');

export async function stageCopy(row, model) {
  const cfg = {
    endpoint: process.env.R2_ENDPOINT, bucket: process.env.R2_BUCKET_NAME || 'ai-rxiv-pdfs',
    accessKeyId: process.env.R2_ACCESS_KEY_ID, secretAccessKey: process.env.R2_SECRET_ACCESS_KEY,
  };
  if (!cfg.endpoint || !cfg.accessKeyId || !cfg.secretAccessKey || !row.etag) throw new Error('Missing R2 config or ETag');
  async function get(key, etag) {
    const { url } = await createR2PresignedUrl(cfg, { method: 'GET', key });
    const res = await fetch(url, { headers: etag ? { 'If-Match': etag } : {}, redirect: 'error' });
    const size = Number(res.headers.get('Content-Length'));
    if (!res.ok || !size || size > 256 * 1024) throw new Error('Unexpected R2 response or size');
    return { data: Buffer.from(await res.arrayBuffer()), etag: res.headers.get('etag') };
  }
  const original = await get(row.pdf_key, row.etag);
  if (row.pdf_hash && sha(original.data) !== row.pdf_hash) throw new Error('Mismatched PDF SHA-256');
  const bytes = await repairArchivalPdf(original.data, row.id, model);
  const digest = sha(bytes);
  const key = `corrections/${row.id}/${digest}.pdf`;
  const put = await createR2PresignedUrl(cfg, { method: 'PUT', key, contentType: 'application/pdf' });
  const res = await fetch(put.url, {
    method: 'PUT', headers: { ...put.headers, 'If-None-Match': '*' }, body: bytes, redirect: 'error',
  });
  if (!res.ok && res.status !== 412) throw new Error('Failed to stage corrected PDF');
  const copy = await get(key);
  if (!copy.etag || !copy.data.equals(bytes)) throw new Error('Failed to verify staged PDF');
  return { key, etag: copy.etag, digest, size: bytes.length };
}
