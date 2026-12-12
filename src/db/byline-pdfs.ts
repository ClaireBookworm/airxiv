import type { Env } from '../types';
import { repairArchivalPdf } from '../lib/archival-pdf.ts';
import { createHash } from 'node:crypto';

type Job = {
  id: string;
  credit: string;
  old_key: string;
  old_etag: string;
  old_sha: string | null;
  attempts: number;
};

const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const limit = 256 * 1024;

// A snapshot mismatch or an unfamiliar document needs review. Transport failures
// are retried. Neither path changes the paper or overwrites the original object.
async function stage(bucket: R2Bucket, job: Job) {
  const source = await bucket.get(job.old_key, { range: { offset: 0, length: limit } });
  if (!source || source.httpEtag !== job.old_etag || source.size > limit) {
    await source?.body.cancel();
    return null;
  }
  const original = new Uint8Array(await source.arrayBuffer());
  if (job.old_sha && digest(original) !== job.old_sha) return null;
  const bytes = await repairArchivalPdf(original, job.id, job.credit).catch(() => null);
  if (!bytes || bytes.length > limit) return null;
  const hash = digest(bytes);
  const key = `corrections/${job.id}/${hash}.pdf`;
  await bucket.put(key, bytes, {
    onlyIf: { etagDoesNotMatch: '*' },
    httpMetadata: { contentType: 'application/pdf' },
  });
  // A prior attempt may already have staged the same bytes.
  const copy = await bucket.get(key, { range: { offset: 0, length: limit } });
  if (!copy || copy.size !== bytes.length || digest(new Uint8Array(await copy.arrayBuffer())) !== hash) {
    throw new Error('Corrected PDF failed verification');
  }
  return { key, hash, etag: copy.httpEtag, size: bytes.length };
}

export async function processBylinePdfs({ DB, PDF_BUCKET }: Pick<Env, 'DB' | 'PDF_BUCKET'>) {
  const { results } = await DB.prepare(
    "SELECT id,credit,old_key,old_etag,old_sha,attempts FROM byline_corrections WHERE pdf_state='pending' ORDER BY attempts,id LIMIT 100"
  ).all<Job>();

  for (const job of results) {
    try {
      const copy = await stage(PDF_BUCKET, job);
      if (!copy) {
        await DB.prepare("UPDATE byline_corrections SET pdf_state='review' WHERE id=? AND pdf_state='pending'")
          .bind(job.id).run();
        continue;
      }
      // One D1 transaction. Recheck the parent and version pins together before
      // moving either pointer. The old key stays in the correction log for rollback.
      await DB.batch([
        DB.prepare(`UPDATE byline_corrections SET pdf_state=CASE WHEN EXISTS (
          SELECT 1 FROM papers p JOIN paper_versions v ON p.id=v.paper_id AND v.version=1
          WHERE p.id=byline_corrections.id AND p.latest_version=1 AND p.status='published'
            AND p.submitter_user_id IS NULL AND p.is_seed=0
            AND v.validation_status='valid' AND v.source_type<>'withdrawn'
            AND NOT EXISTS (SELECT 1 FROM paper_versions WHERE paper_id=p.id AND version<>1)
            AND p.authors_json=new_authors AND v.authors_json=new_authors
            AND p.pdf_r2_key=old_key AND v.pdf_r2_key=old_key AND v.pdf_etag=old_etag
            AND (p.pdf_sha256 IS NULL OR p.pdf_sha256=old_sha)
            AND (v.pdf_sha256 IS NULL OR v.pdf_sha256=old_sha)
          ) THEN 'applying' ELSE 'review' END
          WHERE id=? AND pdf_state='pending' AND old_key=? AND old_etag=? AND old_sha IS ?`)
          .bind(job.id, job.old_key, job.old_etag, job.old_sha),
        DB.prepare(`UPDATE paper_versions SET pdf_r2_key=?,pdf_sha256=?,pdf_etag=?,size_bytes=?,pdf_pages=1
          WHERE version=1 AND paper_id=(SELECT id FROM byline_corrections WHERE id=? AND pdf_state='applying')`)
          .bind(copy.key, copy.hash, copy.etag, copy.size, job.id),
        DB.prepare(`UPDATE papers SET pdf_r2_key=?,pdf_sha256=?,pdf_size_bytes=?,pdf_pages=1,
            updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'),oai_datestamp=date('now')
          WHERE id=(SELECT id FROM byline_corrections WHERE id=? AND pdf_state='applying')`)
          .bind(copy.key, copy.hash, copy.size, job.id),
        DB.prepare("UPDATE byline_corrections SET pdf_state='corrected' WHERE id=? AND pdf_state='applying'")
          .bind(job.id),
      ]);
    } catch (err) {
      console.error('[byline PDF]', job.id, err);
      await DB.prepare(`UPDATE byline_corrections SET attempts=attempts+1,
          pdf_state=CASE WHEN attempts>=2 THEN 'review' ELSE 'pending' END
        WHERE id=? AND attempts=? AND pdf_state='pending'`).bind(job.id, job.attempts).run();
    }
  }
}
