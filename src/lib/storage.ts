import type { Env } from '../types';
import { validatePdfBounded, type PdfValidationOptions, type PdfValidationResult } from './pdf-validate';

/**
 * Deterministic 2-hex-digit shard prefix (256 shards) for uniform R2 prefix distribution
 * across massive PDF and LaTeX source corpora without hot-prefix contention.
 */
export function computeShardPrefix(seed: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return (h & 0xff).toString(16).padStart(2, '0');
}

export function sanitizePaperIdForKey(paperId: string): string {
  return paperId.replace(/[^A-Za-z0-9._-]/g, '_');
}

export function sanitizeHeaderFilename(filename: string): string {
  return filename.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 120) || 'document.pdf';
}

export function extractYymm(paperId: string): string {
  const m = paperId.match(/^(\d{4})\.\d+/);
  if (m) return m[1];
  const native = paperId.match(/^ai-rxiv\/(\d{4})\./);
  if (native) return native[1];
  const old = paperId.match(/\/(\d{4})\d+/);
  if (old) return old[1];
  const now = new Date();
  return `${String(now.getUTCFullYear()).slice(-2)}${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
}

export function pdfKeyForPaper(paperId: string, version: number): string {
  const shard = computeShardPrefix(paperId);
  const yymm = extractYymm(paperId);
  const safeId = sanitizePaperIdForKey(paperId);
  return `pdf/${shard}/${yymm}/${safeId}v${version}.pdf`;
}

export function srcKeyForPaper(paperId: string, version: number): string {
  const shard = computeShardPrefix(paperId);
  const yymm = extractYymm(paperId);
  const safeId = sanitizePaperIdForKey(paperId);
  return `src/${shard}/${yymm}/${safeId}v${version}.tar.gz`;
}

/**
 * Immutable sharded R2 key for uploads (ZERO-COPY publish).
 * Uploaded files land directly in a uniform 256-shard immutable key,
 * so publishing a large PDF is an O(1) D1 metadata pointer commit with 0 bytes copied.
 */
export function immutableUploadKey(uploadId: string, kind: 'pdf' | 'src'): string {
  const now = new Date();
  const yymm = `${String(now.getUTCFullYear()).slice(-2)}${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
  const shard = computeShardPrefix(uploadId);
  const ext = kind === 'pdf' ? 'pdf' : 'tar.gz';
  return `${kind}/${shard}/${yymm}/u_${sanitizePaperIdForKey(uploadId)}.${ext}`;
}

/**
 * Isolated staging R2 key for client-presigned PUTs.
 * On `/presign/complete`, the server validates the staging object and streams it
 * into a server-owned immutableUploadKey, then deletes staging so a client can
 * NEVER overwrite a validated/published PDF using a still-valid presigned URL.
 */
export function stagingUploadKey(uploadId: string, kind: 'pdf' | 'src'): string {
  const ext = kind === 'pdf' ? 'pdf' : 'tar.gz';
  return `staging/${sanitizePaperIdForKey(uploadId)}.${ext}`;
}

export interface ParsedByteRange {
  offset: number;
  length: number;
  end: number;
}

export type RangeParseOutcome =
  | { kind: 'ok'; offset: number; length: number; end: number }
  | { kind: 'unsatisfiable' }
  | { kind: 'ignore' };

/**
 * RFC 9110 §14.1.2/14.2 HTTP byte-range parser:
 * - Unknown units or syntactically invalid byte-range specs return `'ignore'` (-> serve full 200 OK!)
 * - Valid byte-range specs outside `[0, totalSize - 1]` return `'unsatisfiable'` (-> 416)
 */
export function parseHttpRangeStrict(rangeHeader: string | null, totalSize: number): RangeParseOutcome {
  if (!rangeHeader) return { kind: 'ignore' };
  const trimmed = rangeHeader.trim();
  if (!/^bytes=/i.test(trimmed)) return { kind: 'ignore' };
  const rawList = trimmed.slice(6).trim();
  // RFC 9110 §14.2: if a multi-range header is sent, ignore Range and return full 200 OK rather than risking false 416!
  if (rawList.includes(',')) return { kind: 'ignore' };
  const spec = rawList;
  const dashIdx = spec.indexOf('-');
  if (dashIdx === -1) return { kind: 'ignore' };
  const startStr = spec.slice(0, dashIdx).trim();
  const endStr = spec.slice(dashIdx + 1).trim();

  if (startStr === '' && /^\d+$/.test(endStr)) {
    const suffixLen = Number(endStr);
    if (!Number.isSafeInteger(suffixLen) || suffixLen <= 0 || totalSize <= 0) {
      return { kind: 'unsatisfiable' };
    }
    const length = Math.min(suffixLen, totalSize);
    const offset = Math.max(0, totalSize - length);
    return { kind: 'ok', offset, length, end: offset + length - 1 };
  }
  if (!/^\d+$/.test(startStr) || (endStr !== '' && !/^\d+$/.test(endStr))) {
    return { kind: 'ignore' };
  }
  const start = Number(startStr);
  const rawEnd = endStr ? Number(endStr) : totalSize - 1;
  if (!Number.isSafeInteger(start) || (endStr && !Number.isSafeInteger(rawEnd))) {
    return { kind: 'ignore' };
  }
  if (endStr && start > rawEnd) {
    return { kind: 'ignore' };
  }
  if (totalSize <= 0 || start >= totalSize) {
    return { kind: 'unsatisfiable' };
  }
  const end = Math.min(rawEnd, totalSize - 1);
  return { kind: 'ok', offset: start, length: end - start + 1, end };
}

export function parseHttpRange(rangeHeader: string | null, totalSize: number): ParsedByteRange | null {
  const res = parseHttpRangeStrict(rangeHeader, totalSize);
  return res.kind === 'ok' ? { offset: res.offset, length: res.length, end: res.end } : null;
}

/**
 * RFC 9110 §13.1.5 If-Range evaluation:
 * - If If-Range is a weak ETag (`W/...`), it NEVER matches.
 * - If If-Range is a strong ETag (`"..."`), it must match the object's strong ETag exactly.
 * - Otherwise, treat as HTTP-date and compare exact second match with uploaded timestamp.
 */
export function matchesIfRange(ifRange: string, objectHttpEtag: string, uploaded?: Date): boolean {
  const trimmed = ifRange.trim();
  if (!trimmed) return true;
  if (trimmed.startsWith('W/') || trimmed.startsWith('w/')) {
    return false;
  }
  if (trimmed.startsWith('"')) {
    return !objectHttpEtag.startsWith('W/') && trimmed === objectHttpEtag;
  }
  if (uploaded) {
    const parsed = Date.parse(trimmed);
    if (!Number.isNaN(parsed)) {
      return Math.floor(uploaded.getTime() / 1000) === Math.floor(parsed / 1000);
    }
  }
  return false;
}

/**
 * RFC 9110 §8.8.3.2 & §13.1.1/13.1.2 entity-tag list matcher:
 * - Handles `*`, comma-separated lists (`"a", W/"b"`), strong vs weak comparison.
 */
export function matchesEtagHeader(headerVal: string, currentHttpEtag: string, weakComparison: boolean): boolean {
  const trimmed = headerVal.trim();
  if (!trimmed) return false;
  if (trimmed === '*') return true;
  const curIsWeak = currentHttpEtag.startsWith('W/') || currentHttpEtag.startsWith('w/');
  const curOpaque = curIsWeak ? currentHttpEtag.slice(2) : currentHttpEtag;
  const tokens = trimmed.match(/(?:[Ww]\/)?"(?:[^"\\]|\\.)*"/g);
  if (!tokens) return false;
  for (const tok of tokens) {
    const tokIsWeak = tok.startsWith('W/') || tok.startsWith('w/');
    const tokOpaque = tokIsWeak ? tok.slice(2) : tok;
    if (weakComparison) {
      if (tokOpaque === curOpaque) return true;
    } else {
      if (!curIsWeak && !tokIsWeak && tokOpaque === curOpaque) return true;
    }
  }
  return false;
}

/**
 * RFC 9110 §13.2.2 precondition evaluation order for GET/HEAD:
 * 1. If-Match (strong comparison) -> 412 Precondition Failed
 * 2. If-None-Match (weak comparison) -> 304 Not Modified
 */
export function evaluateConditionalPreconditions(request: Request, currentHttpEtag: string): 412 | 304 | null {
  const ifMatch = request.headers.get('if-match');
  if (ifMatch !== null && !matchesEtagHeader(ifMatch, currentHttpEtag, false)) {
    return 412;
  }
  const ifNoneMatch = request.headers.get('if-none-match');
  if (ifNoneMatch !== null && matchesEtagHeader(ifNoneMatch, currentHttpEtag, true)) {
    return 304;
  }
  return null;
}

/**
 * Strictly read-only, zero-copy edge-cached HTTP Range streaming from Cloudflare R2.
 * - NEVER mutates R2 on GET or HEAD (no synthetic writes to canonical keys!)
 * - Supports RFC 9110 If-Match (412), If-None-Match (304), Range (206/416, ignored on HEAD), and If-Range (200 on mismatch)
 * - Downstream public responses always require revalidation (`max-age=60, must-revalidate`) so quarantined/withdrawn
 *   papers cannot be served stale; internal Worker Edge Cache stays strictly behind D1 visibility + live R2 ETag check!
 */
export async function streamObjectFromR2(
  request: Request,
  bucket: R2Bucket,
  key: string,
  options: {
    contentType: string;
    dispositionFilename: string;
    inline?: boolean;
    immutable?: boolean;
    expectedEtag?: string | null;
    allowSeedFallback?: boolean;
    fallbackGenerator?: () => Promise<Uint8Array>;
    waitUntil?: (p: Promise<unknown>) => void;
  }
): Promise<Response> {
  const isHead = request.method === 'HEAD';
  const rangeHeader = request.headers.get('range');
  const ifRange = request.headers.get('if-range');
  const ifMatch = request.headers.get('if-match');
  const ifNoneMatch = request.headers.get('if-none-match');
  const hasPreconditions = ifMatch !== null || ifNoneMatch !== null;
  const safeFilename = sanitizeHeaderFilename(options.dispositionFilename);

  // Force downstream revalidation on every revocable public download (`no-cache, must-revalidate`) so
  // quarantined or withdrawn papers can NEVER be served stale; internal Worker Edge Cache stays strictly behind D1 + live R2 ETag checks!
  const cacheControl = 'public, no-cache, must-revalidate';
  const dispositionValue = `${options.inline ? 'inline' : 'attachment'}; filename="${safeFilename}"`;

  const cache = typeof caches !== 'undefined' ? (caches as unknown as { default?: Cache }).default : undefined;
  const cacheKeyReq = new Request(
    `${new URL(request.url).origin}/__r2cache/${encodeURIComponent(key)}`,
    { method: 'GET' }
  );

  const etagMatchesExpected = (httpEtag: string): boolean =>
    !options.expectedEtag || httpEtag === options.expectedEtag;

  if (cache && request.method === 'GET' && !rangeHeader && !hasPreconditions) {
    const cachedResp = await cache.match(cacheKeyReq);
    if (cachedResp) {
      // Strictly verify current R2 existence, live ETag, AND version-pinned expectedEtag BEFORE serving cached bytes!
      const liveHead = await bucket.head(key);
      if (liveHead && etagMatchesExpected(liveHead.httpEtag) && liveHead.httpEtag === cachedResp.headers.get('etag')) {
        const hitHeaders = new Headers(cachedResp.headers);
        hitHeaders.set('Content-Type', options.contentType);
        hitHeaders.set('Cache-Control', cacheControl);
        hitHeaders.set('Content-Disposition', dispositionValue);
        hitHeaders.set('X-Content-Type-Options', 'nosniff');
        return new Response(cachedResp.body, {
          status: cachedResp.status,
          headers: hitHeaders,
        });
      }
      const evictPromise = cache.delete(cacheKeyReq).catch(() => {});
      if (options.waitUntil) {
        options.waitUntil(evictPromise);
      }
      if (!liveHead && !(options.allowSeedFallback && options.fallbackGenerator)) {
        return new Response('Object not found in R2 storage', { status: 404 });
      }
      if (liveHead && !etagMatchesExpected(liveHead.httpEtag)) {
        return new Response('Object version mismatch in R2 storage', { status: 404 });
      }
    }
  }

  const makeHeaders = (etag: string, extra?: Record<string, string>) =>
    new Headers({
      'Content-Type': options.contentType,
      'Accept-Ranges': 'bytes',
      'ETag': etag,
      'Cache-Control': cacheControl,
      'Content-Disposition': dispositionValue,
      'X-Content-Type-Options': 'nosniff',
      'X-AIRXIV-Storage': 'Cloudflare-R2',
      ...extra,
    });

  // Read-only in-memory responder ONLY for built-in seed catalog records (is_seed === 1, ALLOW_DEMO_SEED === 'true')
  const serveSeedInMemory = async (): Promise<Response> => {
    const bytes = await options.fallbackGenerator!();
    const etag = `"seed-${safeFilename}-${bytes.byteLength}"`;
    const precond = evaluateConditionalPreconditions(request, etag);
    if (precond === 412) return new Response(null, { status: 412, headers: makeHeaders(etag) });
    if (precond === 304) return new Response(null, { status: 304, headers: makeHeaders(etag) });
    if (!isHead) {
      const useRange = Boolean(rangeHeader) && (!ifRange || matchesIfRange(ifRange, etag));
      if (useRange && rangeHeader) {
        const parsed = parseHttpRangeStrict(rangeHeader, bytes.byteLength);
        if (parsed.kind === 'unsatisfiable') {
          return new Response('Requested Range Not Satisfiable', {
            status: 416,
            headers: makeHeaders(etag, { 'Content-Range': `bytes */${bytes.byteLength}` }),
          });
        }
        if (parsed.kind === 'ok') {
          const slice = bytes.subarray(parsed.offset, parsed.end + 1);
          return new Response(slice, {
            status: 206,
            headers: makeHeaders(etag, {
              'Content-Range': `bytes ${parsed.offset}-${parsed.end}/${bytes.byteLength}`,
              'Content-Length': String(parsed.length),
            }),
          });
        }
      }
    }
    return new Response(isHead ? null : bytes, {
      status: 200,
      headers: makeHeaders(etag, { 'Content-Length': String(bytes.byteLength) }),
    });
  };

  // HEAD request: strictly read-only single bucket.head(key); RFC 9110 §14.2 ignores Range on HEAD!
  if (isHead) {
    const headObj = await bucket.head(key);
    if (!headObj) {
      if (options.allowSeedFallback && options.fallbackGenerator) {
        return serveSeedInMemory();
      }
      return new Response(null, { status: 404 });
    }
    if (!etagMatchesExpected(headObj.httpEtag)) {
      return new Response(null, { status: 404 });
    }
    const precond = evaluateConditionalPreconditions(request, headObj.httpEtag);
    if (precond === 412) return new Response(null, { status: 412, headers: makeHeaders(headObj.httpEtag) });
    if (precond === 304) return new Response(null, { status: 304, headers: makeHeaders(headObj.httpEtag) });
    return new Response(null, {
      status: 200,
      headers: makeHeaders(headObj.httpEtag, { 'Content-Length': String(headObj.size) }),
    });
  }

  // GET request: inspect head whenever Range OR preconditions are present so RFC 9110 §13.2.2
  // order (If-Match 412 -> If-None-Match 304 -> If-Range/Range 206/416) is evaluated cleanly
  // AND the R2 GET is pinned to the exact HEAD ETag!
  let parsedRange: ParsedByteRange | null = null;
  let pinnedHeadRawEtag: string | null = null;
  if (rangeHeader || hasPreconditions) {
    const headObj = await bucket.head(key);
    if (!headObj) {
      if (options.allowSeedFallback && options.fallbackGenerator) {
        return serveSeedInMemory();
      }
      return new Response('Object not found in R2 storage', { status: 404 });
    }
    if (!etagMatchesExpected(headObj.httpEtag)) {
      return new Response('Object version mismatch in R2 storage', { status: 404 });
    }
    const precond = evaluateConditionalPreconditions(request, headObj.httpEtag);
    if (precond === 412) return new Response(null, { status: 412, headers: makeHeaders(headObj.httpEtag) });
    if (precond === 304) return new Response(null, { status: 304, headers: makeHeaders(headObj.httpEtag) });

    pinnedHeadRawEtag = headObj.etag;
    if (rangeHeader) {
      const ifRangeOk = !ifRange || matchesIfRange(ifRange, headObj.httpEtag, headObj.uploaded);
      if (ifRangeOk) {
        const parsed = parseHttpRangeStrict(rangeHeader, headObj.size);
        if (parsed.kind === 'unsatisfiable') {
          return new Response('Requested Range Not Satisfiable', {
            status: 416,
            headers: makeHeaders(headObj.httpEtag, { 'Content-Range': `bytes */${headObj.size}` }),
          });
        }
        if (parsed.kind === 'ok') {
          parsedRange = { offset: parsed.offset, length: parsed.length, end: parsed.end };
        }
      }
    }
  }

  let obj: R2Object | R2ObjectBody | null = await bucket.get(key, {
    range: parsedRange ? { offset: parsedRange.offset, length: parsedRange.length } : undefined,
    onlyIf: pinnedHeadRawEtag ? { etagMatches: pinnedHeadRawEtag } : undefined,
  });

  // If the object changed between HEAD and our ETag-pinned GET, re-evaluate preconditions & Range cleanly!
  if (pinnedHeadRawEtag && obj && (!('body' in obj) || obj.body === null)) {
    const freshHead = await bucket.head(key);
    if (!freshHead || !etagMatchesExpected(freshHead.httpEtag)) {
      return new Response('Object not found in R2 storage', { status: 404 });
    }
    const precond = evaluateConditionalPreconditions(request, freshHead.httpEtag);
    if (precond === 412) return new Response(null, { status: 412, headers: makeHeaders(freshHead.httpEtag) });
    if (precond === 304) return new Response(null, { status: 304, headers: makeHeaders(freshHead.httpEtag) });

    parsedRange = null;
    if (rangeHeader) {
      const stillMatchesIfRange = !ifRange || matchesIfRange(ifRange, freshHead.httpEtag, freshHead.uploaded);
      if (stillMatchesIfRange) {
        const reRange = parseHttpRangeStrict(rangeHeader, freshHead.size);
        if (reRange.kind === 'unsatisfiable') {
          return new Response('Requested Range Not Satisfiable', {
            status: 416,
            headers: makeHeaders(freshHead.httpEtag, { 'Content-Range': `bytes */${freshHead.size}` }),
          });
        }
        if (reRange.kind === 'ok') {
          parsedRange = { offset: reRange.offset, length: reRange.length, end: reRange.end };
        }
      }
    }
    obj = await bucket.get(key, {
      range: parsedRange ? { offset: parsedRange.offset, length: parsedRange.length } : undefined,
      onlyIf: { etagMatches: freshHead.etag },
    });
    if (obj && (!('body' in obj) || obj.body === null)) {
      return new Response('Object changed concurrently during read; please retry', { status: 409 });
    }
  }

  if (!obj) {
    if (options.allowSeedFallback && options.fallbackGenerator) {
      return serveSeedInMemory();
    }
    return new Response('Object not found in R2 storage', { status: 404 });
  }
  if (!etagMatchesExpected(obj.httpEtag)) {
    if ('body' in obj && obj.body) {
      await obj.body.cancel().catch(() => {});
    }
    return new Response('Object version mismatch in R2 storage', { status: 404 });
  }

  if (!('body' in obj) || obj.body === null) {
    return new Response('Object changed concurrently during read; please retry', { status: 409 });
  }

  if (parsedRange) {
    return new Response(obj.body, {
      status: 206,
      headers: makeHeaders(obj.httpEtag, {
        'Content-Range': `bytes ${parsedRange.offset}-${parsedRange.end}/${obj.size}`,
        'Content-Length': String(parsedRange.length),
      }),
    });
  }

  const response = new Response(obj.body, {
    status: 200,
    headers: makeHeaders(obj.httpEtag, { 'Content-Length': String(obj.size) }),
  });

  // Non-blocking internal Edge Cache populate ONLY for small objects (<= 4 MiB) so large streams never tee in Worker RAM!
  if (cache && obj.size <= 4 * 1024 * 1024 && !rangeHeader && !hasPreconditions) {
    const cacheClone = response.clone();
    const cacheHeaders = new Headers(cacheClone.headers);
    cacheHeaders.set('Cache-Control', 'public, max-age=86400');
    const cacheableResp = new Response(cacheClone.body, { status: 200, headers: cacheHeaders });
    const putPromise = cache.put(cacheKeyReq, cacheableResp).catch(() => {});
    if (options.waitUntil) {
      options.waitUntil(putPromise);
    }
  }

  return response;
}

/**
 * Bounded O(1)-memory structural PDF validation in R2:
 * Verifies %PDF header, startxref/%%EOF, xref table or XRef stream, /Root /Catalog, and /Pages /Count >= 1
 * using tiny R2 Range reads (< 512 KiB even for multi-GB PDFs).
 */
export async function validatePdfInR2(
  bucket: R2Bucket,
  key: string,
  options?: PdfValidationOptions
): Promise<PdfValidationResult> {
  const head = await bucket.head(key);
  if (!head) {
    // Treat missing R2 object as an inconclusive storage reconciliation case (never destructively quarantine!)
    return {
      valid: false,
      inconclusive: true,
      sizeBytes: 0,
      pageCount: 0,
      headerMagic: '',
      error: 'Object not found in R2 (reconciliation required)',
    };
  }
  const rawEtag = head.etag;
  const pinnedEtag = head.httpEtag;
  let etagChanged = false;
  const res = await validatePdfBounded(
    async (offset, length) => {
      const obj = await bucket.get(key, {
        range: { offset, length },
        onlyIf: { etagMatches: rawEtag },
      });
      if (!obj || !('body' in obj) || obj.body === null || obj.httpEtag !== pinnedEtag) {
        etagChanged = true;
        return new Uint8Array(0);
      }
      return new Uint8Array(await obj.arrayBuffer());
    },
    head.size,
    options
  );
  if (etagChanged) {
    return {
      valid: false,
      inconclusive: true,
      retryable: true,
      sizeBytes: head.size,
      pageCount: 0,
      headerMagic: '',
      error: 'PDF object changed in R2 during validation',
    };
  }
  // Never attach `etag` when validation was refused by transient isolate capacity pressure (`retryable: true`),
  // so callers preserve the assembled upload and return 503 instead of treating it as a document failure!
  if (res.retryable) {
    return res;
  }
  return { ...res, etag: pinnedEtag };
}

/**
 * Streaming O(1)-RAM SHA-256 verification + structural PDF validation against a pinned R2 ETag.
 * Used across reingest, queue validation, and legacy draft publication whenever historical SHA-256
 * digest(s) exist so a different PDF can NEVER be pinned onto a historical digest!
 */
export async function verifyR2PdfWithDigests(
  bucket: R2Bucket,
  key: string,
  expectedDigests: Array<string | null | undefined>,
  options?: PdfValidationOptions
): Promise<PdfValidationResult & { digestMismatch?: boolean; verifiedSha256?: string }> {
  const normalized: string[] = [];
  for (const raw of expectedDigests) {
    if (raw !== null && raw !== undefined && String(raw).trim() !== '') {
      const clean = String(raw).trim().toLowerCase();
      if (!/^[0-9a-f]{64}$/.test(clean)) {
        return {
          valid: false,
          inconclusive: true,
          digestMismatch: true,
          sizeBytes: 0,
          pageCount: 0,
          headerMagic: '',
          error: 'Malformed historical SHA-256 digest prevents safe pinning',
        };
      }
      normalized.push(clean);
    }
  }
  if (normalized.length >= 2 && normalized.some((d) => d !== normalized[0])) {
    return {
      valid: false,
      inconclusive: true,
      digestMismatch: true,
      sizeBytes: 0,
      pageCount: 0,
      headerMagic: '',
      error: 'Stored version and parent SHA-256 digests disagree',
    };
  }
  const requiredSha = normalized[0] ?? null;

  const head = await bucket.head(key);
  if (!head) {
    return {
      valid: false,
      inconclusive: true,
      sizeBytes: 0,
      pageCount: 0,
      headerMagic: '',
      error: 'Object not found in R2 (reconciliation required)',
    };
  }

  if (requiredSha) {
    const obj = await bucket.get(key, { onlyIf: { etagMatches: head.etag } });
    if (!obj || !('body' in obj) || obj.body === null || obj.httpEtag !== head.httpEtag) {
      return {
        valid: false,
        inconclusive: true,
        sizeBytes: head.size,
        pageCount: 0,
        headerMagic: '',
        error: 'R2 object changed during SHA-256 verification',
      };
    }
    let actualSha = '';
    const DigestStreamCtor = (crypto as unknown as { DigestStream?: new (alg: string) => WritableStream<Uint8Array> & { digest: Promise<ArrayBuffer> } }).DigestStream;
    if (typeof DigestStreamCtor === 'function') {
      const ds = new DigestStreamCtor('SHA-256');
      await obj.body.pipeTo(ds);
      const digestBuf = await ds.digest;
      actualSha = Array.from(new Uint8Array(digestBuf), (b) => b.toString(16).padStart(2, '0')).join('');
    } else if (head.size <= 32 * 1024 * 1024) {
      actualSha = await sha256Hex(await obj.arrayBuffer());
    } else {
      await obj.body.cancel().catch(() => {});
      return {
        valid: false,
        inconclusive: true,
        sizeBytes: head.size,
        pageCount: 0,
        headerMagic: '',
        error: 'Streaming SHA-256 unavailable for >32 MiB object in this runtime',
      };
    }
    if (actualSha !== requiredSha) {
      return {
        valid: false,
        inconclusive: true,
        digestMismatch: true,
        sizeBytes: head.size,
        pageCount: 0,
        headerMagic: '',
        etag: head.httpEtag,
        error: 'R2 object SHA-256 does not match historical digest',
      };
    }
  }

  const val = await validatePdfInR2(bucket, key, options);
  if (val.etag && val.etag !== head.httpEtag) {
    return {
      valid: false,
      inconclusive: true,
      sizeBytes: head.size,
      pageCount: 0,
      headerMagic: '',
      error: 'R2 object changed between digest verification and structural validation',
    };
  }
  return { ...val, verifiedSha256: requiredSha ?? undefined };
}

export async function sha256Hex(data: ArrayBuffer | Uint8Array): Promise<string> {
  const buf = data instanceof Uint8Array ? data : new Uint8Array(data);
  const digest = await crypto.subtle.digest('SHA-256', buf);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}
