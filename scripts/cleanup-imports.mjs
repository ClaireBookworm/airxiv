#!/usr/bin/env node
// Review first. This tool never executes a D1 write. See README for staging and application.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { matchesLegacyByline } from '../src/lib/legacy-byline.ts';
import { stageCopy } from './repair-archival-pdf.mjs';

// Hex literals also keep arbitrary quotes, newlines and semicolons out of Wrangler's SQL splitter.
export const sql = (value) => value === null ? 'NULL' : `CAST(X'${Buffer.from(value).toString('hex')}' AS TEXT)`;

export const scanQuery = (cursor) => `
  SELECT p.id, p.title, p.comments, p.journal_ref, p.authors_json, p.updated_at,
         p.latest_version, p.pdf_r2_key AS pdf_key, p.pdf_sha256 AS pdf_hash, v.pdf_etag AS etag
  FROM papers p JOIN paper_versions v ON v.paper_id=p.id AND v.version=p.latest_version
  WHERE p.id > ${sql(cursor)} AND p.status='published' AND p.is_seed=0
    AND p.submitter_user_id IS NULL AND p.ai_models_json='[]'
  ORDER BY p.id LIMIT 250`;

export async function candidate(row) {
  const [first] = JSON.parse(row.authors_json);
  return first && Object.keys(first).length === 1 &&
    await matchesLegacyByline(row.id, first.name, row.comments, row.journal_ref);
}

// Operate on unchanged single-version imports only. Preserve all other author metadata.
// Apply each pair in one D1 file import. The second statement requires the corrected snapshot.
export function correctionSql(row, copy) {
  const { id, authors_json, comments, journal_ref, updated_at, pdf_key, pdf_hash, etag } = row;
  if (row.latest_version !== 1) throw new Error('Review multi-version paper separately');
  if (pdf_key && !copy && row.keep_source_pdf !== true) throw new Error('PDF review needed');
  const rest = JSON.parse(authors_json).slice(1);
  const json = sql(JSON.stringify(rest));
  const text = sql(rest.map((a) => a.name).join(', '));
  const parent = `id=${sql(id)} AND latest_version=1 AND is_seed=0 AND status='published'
    AND submitter_user_id IS NULL AND updated_at=${sql(updated_at)}
    AND authors_json=${sql(authors_json)} AND ai_models_json='[]'
    AND comments IS ${sql(comments)} AND journal_ref IS ${sql(journal_ref)}
    AND pdf_r2_key IS ${sql(pdf_key)} AND pdf_sha256 IS ${sql(pdf_hash)}`;
  const version = `paper_id=${sql(id)} AND version=1 AND validation_status='valid' AND ai_models_json='[]'`;
  const pdf = copy ? `, pdf_r2_key=${sql(copy.key)}, pdf_sha256=${sql(copy.digest)}, pdf_pages=1` : '';
  return `UPDATE paper_versions SET authors_json=${json}${pdf}${copy ? `, size_bytes=${copy.size}, pdf_etag=${sql(copy.etag)}` : ''}
    WHERE ${version} AND (authors_json IS NULL OR authors_json=${sql(authors_json)})
    AND pdf_r2_key IS ${sql(pdf_key)} AND pdf_etag IS ${sql(etag)}
    AND (pdf_sha256 IS NULL OR pdf_sha256 IS ${sql(pdf_hash)})
    AND EXISTS (SELECT 1 FROM papers WHERE ${parent});
UPDATE papers SET authors_json=${json}, authors_text=${text},
    updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'), oai_datestamp=date('now')${pdf}${copy ? `, pdf_size_bytes=${copy.size}` : ''}
    WHERE ${parent} AND EXISTS (SELECT 1 FROM paper_versions WHERE ${version}
      AND authors_json=${json} AND pdf_r2_key IS ${sql(copy?.key ?? pdf_key)}
      AND pdf_etag IS ${sql(copy?.etag ?? etag)});`;
}

export async function scan(target, includeAll = false) {
  let cursor = '';
  while (true) {
    const output = execFileSync('npx', ['wrangler', 'd1', 'execute', 'ai-rxiv-db', target,
      '--json', '--command', scanQuery(cursor)], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
    const rows = JSON.parse(output)[0].results;
    if (!rows.length) break;
    for (const row of rows) {
      if (includeAll || await candidate(row)) console.log(JSON.stringify(row));
      cursor = row.id;
    }
  }
}

async function main([mode, file, flag]) {
  if (mode === '--scan' && ['--local', '--remote'].includes(file)) return scan(file);
  if (mode !== '--reviewed' || !file || (flag && flag !== '--stage-pdfs')) {
    throw new Error('Use --scan --local|--remote or --reviewed FILE [--stage-pdfs]');
  }
  const statements = [];
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean)) {
    const row = JSON.parse(line);
    if (!await candidate(row) || row.latest_version !== 1) throw new Error('Unsupported record ' + row.id);
    const [first] = JSON.parse(row.authors_json);
    const copy = row.pdf_key && row.keep_source_pdf !== true && flag === '--stage-pdfs'
      ? await stageCopy(row, first.name) : null;
    statements.push(correctionSql(row, copy));
  }
  console.log(statements.join('\n'));
}

if (import.meta.main) await main(process.argv.slice(2));
