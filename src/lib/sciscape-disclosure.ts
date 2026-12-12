import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { inflateRawSync } from 'node:zlib';
import { validateModels } from './model-values.ts';

const path = 'files/sciscape/agents.json';
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const github = /^https:\/\/raw\.githubusercontent\.com\/([\w-]+\/[\w.-]+)\/main\/sci\/archive\.json$/;
const hf = 'https://huggingface.co/datasets/anzahorodnii/sci-archive1/resolve/main';
type Request = (url: string, init: RequestInit) => Promise<Response>;

// Only construct known public archive layouts. Never request an arbitrary
// descriptor, manifest URL or file path supplied by a catalog entry.
function archive(descriptor: string, id: string) {
  const shard = id.slice(0, 2);
  const suffix = '/sci/publications/' + shard + '/' + id + '/';
  const repo = github.exec(descriptor)?.[1];
  if (repo && !repo.endsWith('/..') && !repo.endsWith('/.')) return {
    root: 'https://raw.githubusercontent.com/' + repo + '/main' + suffix,
    zip: `https://github.com/${repo}/releases/download/sci-${shard}/${id}.zip`,
  };
  if (descriptor === hf + '/sci/archive.json') return { root: hf + suffix, zip: `${hf}/bundles/${shard}/${id}.zip` };
  if (descriptor === 'https://longshelf.azaho.org/.well-known/sci/archive.json') {
    return { root: `https://longshelf.azaho.org/entries/${id}/`, zip: `https://longshelf.azaho.org/bundles/${id}.zip` };
  }
  if (descriptor === 'https://xide.quest/.well-known/sci/archive.json') {
    return { root: 'https://xide.quest' + suffix, zip: `https://xide.quest/sci/bundles/${shard}/${id}.zip` };
  }
}

async function read(request: Request, url: string, signal: AbortSignal, size: number, offset?: number) {
  const headers: Record<string, string> = offset === undefined ? {} : { Range: `bytes=${offset}-${offset+size-1}` };
  headers['User-Agent'] = 'AI-RXIV/1.0 (+https://ai-rxiv.com)';
  for (let hop = 0; hop < 4; hop++) {
    const res = await request(url, { signal, headers, redirect: 'manual' });
    const location = res.headers.get('location');
    if (location && res.status >= 300 && res.status < 400) {
      await res.body?.cancel();
      const next = new URL(location, url);
      if (next.origin !== new URL(url).origin && next.origin !== 'https://release-assets.githubusercontent.com' &&
          !/^https:\/\/[\w-]+\.xethub\.hf\.co$/.test(next.origin)) break;
      url = next.href;
      continue;
    }
    const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(res.headers.get('content-range') ?? '');
    if (!res.ok || !res.body || Number(res.headers.get('content-length')) > size ||
        (offset !== undefined && (res.status !== 206 || !range || Number(range[1]) !== offset))) {
      await res.body?.cancel();
      break;
    }
    const reader = res.body.getReader();
    const bytes = Buffer.alloc(size);
    let n = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (n + value.length > size) {
        await reader.cancel();
        throw new Error('Archive entry too large');
      }
      bytes.set(value, n);
      n += value.length;
    }
    if (offset !== undefined && (n !== size || Number(range?.[2]) !== offset + n - 1 ||
        !Number.isSafeInteger(Number(range?.[3])) || Number(range?.[3]) < offset + n)) {
      throw new Error('Invalid archive range');
    }
    return { bytes: bytes.subarray(0, n), total: Number(range?.[3]), url };
  }
  throw new Error('Archive entry unavailable');
}

// Some publishers keep only the manifest in Git and the actual files in a
// release ZIP. Read a bounded directory tail and one member, never the bundle.
async function bundled(request: Request, zip: string, signal: AbortSignal) {
  const { url, total } = await read(request, zip, signal, 1, 0);
  const size = Math.min(total, 128 * 1024);
  const { bytes: tail } = await read(request, url, signal, size, total - size);
  const pos = tail.lastIndexOf(path) - 46;
  if (pos < 0 || tail.readUInt32LE(pos) !== 0x02014b50 || tail.readUInt16LE(pos + 28) !== path.length) return;
  const offset = tail.readUInt32LE(pos + 42);
  const length = tail.readUInt32LE(pos + 20);
  if (length > 16384 || offset >= total) return;
  const { bytes } = await read(request, url, signal, Math.min(total - offset, length + 4096), offset);
  if (bytes.readUInt32LE(0) !== 0x04034b50 || bytes.readUInt16LE(26) !== path.length ||
      bytes.toString('utf8', 30, 30 + path.length) !== path) return;
  const start = 30 + path.length + bytes.readUInt16LE(28);
  const member = bytes.subarray(start, start + length);
  if (bytes.readUInt16LE(8) === 0) return member;
  if (bytes.readUInt16LE(8) === 8) return inflateRawSync(member, { maxOutputLength: 8192 });
}

export async function disclosedModels(id: string, descriptors: unknown, request: Request): Promise<string[]> {
  if (!/^[a-f0-9]{64}$/.test(id) || !Array.isArray(descriptors)) return [];
  const signal = AbortSignal.timeout(10000);
  for (const descriptor of descriptors.slice(0, 3)) {
    const src = typeof descriptor === 'string' && archive(descriptor, id);
    if (!src) continue;
    try {
      const manifest = await read(request, src.root + 'manifest.json', signal, 512 * 1024);
      if (hash(manifest.bytes) !== id) continue;
      const entry = JSON.parse(manifest.bytes.toString('utf8')).files?.[path];
      if (!entry || !Number.isInteger(entry.bytes) || entry.bytes < 1 || entry.bytes > 8192) return [];
      const direct = await read(request, src.root + path, signal, entry.bytes).catch(() => null);
      const file = direct?.bytes ?? await bundled(request, src.zip, signal);
      if (!file || file.length !== entry.bytes || hash(file) !== entry.sha256) continue;
      const record = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(file));
      const agents = Array.isArray(record) ? record : record?.agents ?? [record];
      if (!Array.isArray(agents)) return [];
      const labels = agents.map(a => a?.model).filter(m => typeof m === 'string' &&
        !/^(?:not recorded\b.*|unknown|unspecified|none|n\/a|gemini|codex|claude code|chatgpt)$/i.test(m.trim()));
      const result = validateModels(labels);
      return result.ok ? result.models : [];
    } catch {
      // A missing optional disclosure must not prevent a metadata import.
    }
  }
  return [];
}
