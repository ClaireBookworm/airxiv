/**
 * Pure Web Crypto AWS Signature V4 presigner for Cloudflare R2 S3-compatible API.
 * Enables TRUE direct-to-R2 client uploads/downloads for arbitrarily large (5GB+) PDFs
 * with ZERO bytes passing through Worker RAM or Worker CPU!
 */

const enc = new TextEncoder();

function toHex(buf: ArrayBuffer | Uint8Array): string {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

async function hmacSha256(key: Uint8Array | ArrayBuffer, data: string): Promise<ArrayBuffer> {
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    key,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  return crypto.subtle.sign('HMAC', cryptoKey, enc.encode(data));
}

async function sha256Hex(data: string): Promise<string> {
  const hash = await crypto.subtle.digest('SHA-256', enc.encode(data));
  return toHex(hash);
}

function encodeRfc3986(str: string): string {
  return encodeURIComponent(str).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
}

export interface R2PresignConfig {
  endpoint: string;        // e.g. https://<account_id>.r2.cloudflarestorage.com
  bucket: string;          // e.g. arxiv-pdfs
  accessKeyId: string;
  secretAccessKey: string;
}

export async function createR2PresignedUrl(
  cfg: R2PresignConfig,
  opts: {
    method: 'PUT' | 'GET' | 'HEAD';
    key: string;
    expiresInSeconds?: number;
    contentType?: string;
    contentLength?: number;
    queryParams?: Record<string, string>;
  }
): Promise<{ url: string; expiresAt: string; method: string; headers: Record<string, string> }> {
  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);
  const region = 'auto';
  const service = 's3';
  const expires = Math.min(3600, Math.max(60, opts.expiresInSeconds ?? 900));

  const endpointUrl = new URL(cfg.endpoint.replace(/\/$/, ''));
  const host = endpointUrl.host;
  const encodedKey = opts.key
    .split('/')
    .map((seg) => encodeRfc3986(seg))
    .join('/');
  const canonicalUri = `/${encodeRfc3986(cfg.bucket)}/${encodedKey}`;

  const credentialScope = `${dateStamp}/${region}/${service}/aws4_request`;
  const signedHeadersList = ['host'];
  const headerLines = [`host:${host}\n`];
  const requiredHeaders: Record<string, string> = {};

  if (opts.contentType && opts.method === 'PUT') {
    signedHeadersList.push('content-type');
    headerLines.push(`content-type:${opts.contentType}\n`);
    requiredHeaders['Content-Type'] = opts.contentType;
  }
  if (opts.contentLength && opts.contentLength > 0 && opts.method === 'PUT') {
    signedHeadersList.push('content-length');
    headerLines.push(`content-length:${opts.contentLength}\n`);
    requiredHeaders['Content-Length'] = String(opts.contentLength);
  }
  signedHeadersList.sort();
  headerLines.sort();
  const signedHeaders = signedHeadersList.join(';');

  const params: [string, string][] = [
    ['X-Amz-Algorithm', 'AWS4-HMAC-SHA256'],
    ['X-Amz-Credential', `${cfg.accessKeyId}/${credentialScope}`],
    ['X-Amz-Date', amzDate],
    ['X-Amz-Expires', String(expires)],
    ['X-Amz-SignedHeaders', signedHeaders],
  ];
  if (opts.queryParams) {
    for (const [k, v] of Object.entries(opts.queryParams)) {
      params.push([k, v]);
    }
  }
  params.sort((a, b) => (a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0])));

  const canonicalQueryString = params
    .map(([k, v]) => `${encodeRfc3986(k)}=${encodeRfc3986(v)}`)
    .join('&');

  const canonicalRequest = [
    opts.method,
    canonicalUri,
    canonicalQueryString,
    headerLines.join(''),
    signedHeaders,
    'UNSIGNED-PAYLOAD',
  ].join('\n');

  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    await sha256Hex(canonicalRequest),
  ].join('\n');

  const kDate = await hmacSha256(enc.encode(`AWS4${cfg.secretAccessKey}`), dateStamp);
  const kRegion = await hmacSha256(kDate, region);
  const kService = await hmacSha256(kRegion, service);
  const kSigning = await hmacSha256(kService, 'aws4_request');
  const signature = toHex(await hmacSha256(kSigning, stringToSign));

  const url = `${endpointUrl.origin}${canonicalUri}?${canonicalQueryString}&X-Amz-Signature=${signature}`;
  return {
    url,
    expiresAt: new Date(now.getTime() + expires * 1000).toISOString(),
    method: opts.method,
    headers: requiredHeaders,
  };
}

const EMPTY_PAYLOAD_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

/**
 * Zero-RAM Atomic R2 Server-Side CopyObject (S3 SigV4):
 * Copies up to 5 GiB from `staging/` -> server-owned immutable key ENTIRELY inside R2
 * with 0 bytes flowing through Worker RAM/CPU and atomic ETag pinning (`x-amz-copy-source-if-match`)!
 */
export async function copyR2ObjectServerSide(
  cfg: R2PresignConfig,
  opts: {
    sourceKey: string;
    destKey: string;
    ifMatchEtag: string;
    contentType: string;
  }
): Promise<{ ok: boolean; status: number; etag?: string; error?: string }> {
  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);
  const region = 'auto';
  const service = 's3';

  const endpointUrl = new URL(cfg.endpoint.replace(/\/$/, ''));
  const host = endpointUrl.host;
  const encodeKey = (k: string) =>
    k
      .split('/')
      .map((seg) => encodeRfc3986(seg))
      .join('/');

  const canonicalUri = `/${encodeRfc3986(cfg.bucket)}/${encodeKey(opts.destKey)}`;
  const copySource = `/${encodeRfc3986(cfg.bucket)}/${encodeKey(opts.sourceKey)}`;
  const credentialScope = `${dateStamp}/${region}/${service}/aws4_request`;

  const rawHeaders: Record<string, string> = {
    'cf-copy-destination-if-none-match': '*',
    'content-type': opts.contentType,
    host,
    'x-amz-content-sha256': EMPTY_PAYLOAD_SHA256,
    'x-amz-copy-source': copySource,
    'x-amz-copy-source-if-match': opts.ifMatchEtag,
    'x-amz-date': amzDate,
    'x-amz-metadata-directive': 'REPLACE',
  };

  const sortedKeys = Object.keys(rawHeaders).sort();
  const canonicalHeaders = sortedKeys.map((k) => `${k}:${rawHeaders[k].trim()}\n`).join('');
  const signedHeaders = sortedKeys.join(';');

  const canonicalRequest = [
    'PUT',
    canonicalUri,
    '',
    canonicalHeaders,
    signedHeaders,
    EMPTY_PAYLOAD_SHA256,
  ].join('\n');

  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    await sha256Hex(canonicalRequest),
  ].join('\n');

  const kDate = await hmacSha256(enc.encode(`AWS4${cfg.secretAccessKey}`), dateStamp);
  const kRegion = await hmacSha256(kDate, region);
  const kService = await hmacSha256(kRegion, service);
  const kSigning = await hmacSha256(kService, 'aws4_request');
  const signature = toHex(await hmacSha256(kSigning, stringToSign));

  const authHeader = `AWS4-HMAC-SHA256 Credential=${cfg.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

  const res = await fetch(`${endpointUrl.origin}${canonicalUri}`, {
    method: 'PUT',
    headers: {
      Authorization: authHeader,
      'cf-copy-destination-if-none-match': '*',
      'Content-Type': opts.contentType,
      'x-amz-content-sha256': EMPTY_PAYLOAD_SHA256,
      'x-amz-copy-source': copySource,
      'x-amz-copy-source-if-match': opts.ifMatchEtag,
      'x-amz-date': amzDate,
      'x-amz-metadata-directive': 'REPLACE',
    },
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    return { ok: false, status: res.status, error: errText.slice(0, 300) };
  }
  const xml = await res.text().catch(() => '');
  if (!xml || /<Error[\s>]/i.test(xml) || !/<CopyObjectResult[\s>]/i.test(xml)) {
    return { ok: false, status: res.status, error: `CopyObject returned embedded error or malformed body: ${xml.slice(0, 200)}` };
  }
  const etagMatch = xml.match(/<ETag>([^<]+)<\/ETag>/i);
  if (!etagMatch?.[1]?.trim()) {
    return { ok: false, status: res.status, error: 'CopyObjectResult missing ETag' };
  }
  return { ok: true, status: res.status, etag: etagMatch[1].trim() };
}
