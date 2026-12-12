// Only the single-page template produced by AI-RXIV's historical importer.
// Stage a verified copy under a fresh content-addressed key. Never overwrite a manuscript.
import { createHash } from 'node:crypto';
import { inflateSync } from 'node:zlib';
import { PDFDocument, PDFName, PDFRawStream } from 'pdf-lib';
import { validatePdfBuffer } from '../src/lib/pdf-validate.ts';
import { createR2PresignedUrl } from '../src/lib/r2-presign.ts';

const sha = (data) => createHash('sha256').update(data).digest('hex');

export async function repairArchivalPdf(bytes, id, model) {
  const doc = await PDFDocument.load(bytes, { updateMetadata: false });
  const author = doc.getAuthor();
  if (doc.getProducer() !== 'AI-RXIV Archival PDF Engine' || doc.getPageCount() !== 1 ||
      !(author === model || author?.startsWith(model + ', '))) {
    throw new Error('Not a matching AI-RXIV archival PDF');
  }
  const page = doc.getPage(0);
  const stream = page.node.Contents();
  if (!(stream instanceof PDFRawStream) || stream.dict.get(PDFName.of('Filter'))?.toString() !== '/FlateDecode') {
    throw new Error('Unexpected archival stream');
  }
  const text = inflateSync(stream.contents, { maxOutputLength: 256 * 1024 }).toString('latin1');
  const marker = 'AI-RXIV ARCHIVAL PREPRINT  |  arXiv:' + id + 'v1 ';
  const byline = /^BT \/F3 10\.5 Tf [\d.]+ [\d.]+ Td \(/m.exec(text);
  if (!text.includes(marker) || !byline) throw new Error('Unrecognized title page');
  const start = byline.index + byline[0].length;
  const prefix = author === model ? model : model + ', ';
  if (!text.startsWith(prefix, start) || (author === model && !text.startsWith(') Tj ET', start + prefix.length))) {
    throw new Error('Byline does not match the document author');
  }
  const corrected = text.slice(0, start) + text.slice(start + prefix.length);
  // Replace the original stream at its own reference so no old text stream remains.
  const ref = doc.context.getObjectRef(stream);
  if (!ref) throw new Error('Missing page stream reference');
  doc.context.assign(ref, doc.context.flateStream(Buffer.from(corrected, 'latin1')));
  doc.setAuthor(author.slice(prefix.length));
  const data = Buffer.from(await doc.save({ useObjectStreams: false }));
  const result = await validatePdfBuffer(data);
  if (!result.valid || result.pageCount !== 1) throw new Error('Invalid corrected PDF');
  return data;
}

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
