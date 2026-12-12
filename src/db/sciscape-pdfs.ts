import { PDFDocument, PDFName, PDFRawStream } from 'pdf-lib';
import { createHash } from 'node:crypto';
import type { Env } from '../types';
import { isSciScapePlaceholder } from '../lib/archival-pdf.ts';
import { validatePdfBuffer } from '../lib/pdf-validate.ts';
import { MAX_PDF, renderSciScape } from '../lib/sciscape-render.ts';

type Source = {
  id: string;
  digest: string;
  title: string;
  old_key: string | null;
  old_etag: string | null;
  old_sha: string | null;
  old_size: number;
};
type Bindings = Pick<Env, 'DB' | 'PDF_BUCKET' | 'SCISCAPE_BROWSER'>;
const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

// D1 is the durable queue. A short-lived token owns each broker delivery.
// If a send or a consumer dies, the next dispatch can reclaim its expired lease.
export async function dispatchSciScapePdfs(env: Env) {
  const limit = Number(env.SCISCAPE_PDFS_PER_MINUTE);
  if (!env.INGEST_QUEUE || !env.SCISCAPE_BROWSER || !Number.isInteger(limit) || limit < 1) return;
  // Reserve up to five slots for fresh imports. The initial backfill fills
  // the rest of the batch, so total dispatch never exceeds 100 per tick.
  const count = Math.min(limit, 100);
  const { results } = await env.DB.prepare(`
    UPDATE sciscape_pdf_jobs SET token=lower(hex(randomblob(16))), state='sent', due=unixepoch()+900
    WHERE id IN (
      SELECT id FROM (
        SELECT id FROM sciscape_pdf_jobs
        WHERE backfill=0 AND state IN ('queued','sent','running') AND due<=unixepoch()
        ORDER BY due,id LIMIT 5
      )
      UNION ALL
      SELECT id FROM (
        SELECT id FROM sciscape_pdf_jobs
        WHERE backfill=1 AND state IN ('queued','sent','running') AND due<=unixepoch()
        ORDER BY due,id LIMIT ?
      )
      LIMIT ?
    )
    RETURNING id,token`).bind(count, count).all<{ id: string; token: string }>();
  if (results.length) {
    await env.INGEST_QUEUE.sendBatch(results.map(({ id, token }, i) => ({
      body: { jobType: 'sciscape_pdf' as const, paperId: id, jobId: token },
      delaySeconds: Math.floor(i * 60 / results.length),
    })));
  }
}

async function isPlaceholder(bucket: R2Bucket, source: Source) {
  if (source.old_key === null) return true; // A metadata-only import with no attached file.
  const file = await bucket.get(source.old_key, { range: { offset: 0, length: 262144 } });
  if (!file) throw new Error('Missing previous PDF');
  if (file.httpEtag !== source.old_etag || file.size > 262144) {
    await file.body.cancel();
    return false;
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (source.old_sha && hash(bytes) !== source.old_sha) return false;
  // A short paper or a one-page upload alone is never evidence of a placeholder.
  return isSciScapePlaceholder(bytes, source.id, source.digest);
}

export async function checkSciScapePdf(bytes: Uint8Array, digest: string) {
  if (!bytes.length || bytes.length > MAX_PDF) return 0;
  const result = await validatePdfBuffer(bytes);
  if (!result.valid) return 0;
  // Check the catalog's XMP stream. Text in the publication body is not evidence.
  const doc = await PDFDocument.load(bytes, { updateMetadata: false });
  const stream = doc.catalog.lookup(PDFName.of('Metadata'));
  if (!(stream instanceof PDFRawStream) || stream.getContentsSize() > 256 * 1024) return 0;
  const xmp = stream.getContentsString();
  if (!xmp.includes(`<dc:identifier>sci:sha256:${digest}</dc:identifier>`) ||
      !xmp.includes(`<dc:source>https://sciscape.io/p/${digest}</dc:source>`) ||
      !xmp.includes('<xmp:CreatorTool>SciScape paper renderer</xmp:CreatorTool>')) return 0;
  return result.pageCount;
}

async function stage(bucket: R2Bucket, digest: string, bytes: Uint8Array) {
  const sha = hash(bytes);
  const key = `sciscape/${digest}/${sha}.pdf`;
  await bucket.put(key, bytes, {
    onlyIf: { etagDoesNotMatch: '*' }, httpMetadata: { contentType: 'application/pdf' },
  });
  const saved = await bucket.get(key, { range: { offset: 0, length: bytes.length } });
  if (!saved || saved.size !== bytes.length || hash(new Uint8Array(await saved.arrayBuffer())) !== sha) {
    throw new Error('Staged PDF failed verification');
  }
  return { key, sha, etag: saved.httpEtag };
}

export async function consumeSciScapePdf(
  { DB, PDF_BUCKET, SCISCAPE_BROWSER }: Bindings, id: string, token: string, render = renderSciScape,
) {
  const job = await DB.prepare(`UPDATE sciscape_pdf_jobs SET state='running',attempts=attempts+1,
    due=unixepoch()+900 WHERE id=? AND token=? AND state='sent' RETURNING digest,attempts`)
    .bind(id, token).first<{ digest: string; attempts: number }>();
  if (!job) return; // Stale or duplicate delivery.

  const fail = (reason: string, retry = false) => DB.prepare(`UPDATE sciscape_pdf_jobs
    SET state=?,token=NULL,reason=?,due=unixepoch()+? WHERE id=? AND token=? AND state='running'`)
    .bind(retry && job.attempts < 5 ? 'queued' : 'review', reason, 60 * 4 ** Math.min(job.attempts, 4), id, token).run();

  try {
    if (job.attempts > 5) return await fail('render lease expired repeatedly');
    const source = await DB.prepare('SELECT * FROM sciscape_pdf_sources WHERE id=? AND digest=?')
      .bind(id, job.digest).first<Source>();
    if (!source) return await fail('source changed');
    if (!await isPlaceholder(PDF_BUCKET, source)) return await fail('existing PDF is not a verified placeholder');
    if (!SCISCAPE_BROWSER) return await fail('browser unavailable', true);
    const bytes = await render(SCISCAPE_BROWSER, source.digest);
    const pages = await checkSciScapePdf(bytes, source.digest);
    if (!pages) return await fail('invalid PDF or mismatched SCI identity');
    if (source.old_key && (await PDF_BUCKET.head(source.old_key))?.httpEtag !== source.old_etag) {
      return await fail('original changed during render');
    }
    const copy = await stage(PDF_BUCKET, source.digest, bytes);

    // Freeze eligibility inside the same D1 transaction as both pointer changes.
    // Re-read the view to catch withdrawals, ownership, source or version changes.
    const owned = `SELECT id FROM sciscape_pdf_jobs WHERE id=? AND token=? AND state='applying'`;
    await DB.batch([
      DB.prepare(`UPDATE sciscape_pdf_jobs SET state='applying',
          old_key=?,old_etag=?,old_sha=?,old_size=?,new_key=?,new_sha=?
        WHERE id=? AND token=? AND state='running' AND EXISTS (
          SELECT 1 FROM sciscape_pdf_sources s WHERE s.id=sciscape_pdf_jobs.id
          AND s.digest=sciscape_pdf_jobs.digest AND s.title=? AND s.old_key IS ? AND s.old_etag IS ?
          AND s.old_sha IS ? AND s.old_size=?)`)
        .bind(source.old_key, source.old_etag, source.old_sha, source.old_size, copy.key, copy.sha,
          id, token, source.title, source.old_key, source.old_etag, source.old_sha, source.old_size),
      DB.prepare(`UPDATE paper_versions SET pdf_r2_key=?,pdf_sha256=?,pdf_etag=?,size_bytes=?,pdf_pages=?
        WHERE version=1 AND paper_id=(${owned})`).bind(copy.key, copy.sha, copy.etag, bytes.length, pages, id, token),
      DB.prepare(`UPDATE papers SET has_pdf=1,pdf_r2_key=?,pdf_sha256=?,pdf_size_bytes=?,pdf_pages=?,
        updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'),oai_datestamp=date('now')
        WHERE id=(${owned})`).bind(copy.key, copy.sha, bytes.length, pages, id, token),
      DB.prepare(`UPDATE sciscape_pdf_jobs SET token=NULL,
        reason=CASE WHEN state='applying' THEN NULL ELSE 'source changed during render' END,
        state=CASE WHEN state='applying' THEN 'done' ELSE 'review' END WHERE id=? AND token=?`).bind(id, token),
    ]);
  } catch (err) {
    console.error('[SciScape PDF]', id, err);
    await fail('render or storage failure', true);
  }
}
