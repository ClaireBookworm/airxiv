/**
 * Bounded, zero-dependency O(1)-memory structural PDF validator for Cloudflare Workers.
 *
 * Verifies real PDF structure under strict shared per-document resource budgets:
 *  1. Valid `%PDF-1.x` / `%PDF-2.x` header at offset 0
 *  2. Valid `startxref <offset>` + `%%EOF` trailer within the final 8 KiB
 *  3. Multi-chunk classic `xref` tables + hybrid `/XRefStm` + PDF 1.5+ `/Type /XRef` streams
 *     (uncompressed or `/FlateDecode` + optional PNG predictor), retaining free entries as tombstones
 *     so `/Prev` revisions can never resurrect freed objects, and counting ALL declared rows against
 *     a shared 65,536-row budget.
 *  4. Shared per-document budgets for R2 reads (128, with 8×64 KiB read-window coalescing), page-tree
 *     nodes (1,024), cumulative inflated bytes (4 MiB), and cached decoded `/ObjStm` streams (max 24).
 *     Exceeding a safety budget sets `inconclusive: true` so background jobs never destructively
 *     quarantine valid giant PDFs.
 *  5. Typed top-level dictionary parsing (with `#XX` name decoding), signed PDF integer parsing, exact
 *     generation matching, ObjStm header & exact index-slot verification, and full bounded `/Kids` page-tree
 *     verification checking `/Parent` links and exact leaf `/Page` count against `/Count`!
 */

export interface PdfValidationResult {
  valid: boolean;
  inconclusive?: boolean;
  /** True when validation could not run due to transient capacity/transport pressure (never definitive rejection!). */
  retryable?: boolean;
  sizeBytes: number;
  pageCount: number;
  headerMagic: string;
  etag?: string;
  error?: string;
}

export type BoundedRangeReader = (offset: number, length: number) => Promise<Uint8Array>;

const MAX_XREF_CHUNK = 131_072;
const MAX_XREF_CHUNKS_PER_SECTION = 12;
const MAX_OBJ_CHUNK = 32_768;
const READ_WINDOW_SIZE = 65_536;
const MAX_READ_CACHE_SLOTS = 8;
const MAX_OBJSTM_CHUNK = 262_144;
const MAX_INFLATE_PER_STREAM = 1_048_576;
const MAX_INFLATE_TOTAL = 4_194_304;
const MAX_XREF_ROWS_TOTAL = 65_536;
const MAX_READS_TOTAL = 128;
const MAX_TREE_NODES_TOTAL = 1024;
const MAX_PAGE_TREE_DEPTH = 16;
const MAX_CACHED_OBJSTMS = 24;
const MAX_XREF_PREV_HOPS = 32;

interface XrefEntry {
  /** 0 = free tombstone, 1 = uncompressed byte offset, 2 = compressed inside ObjStm */
  type: 0 | 1 | 2;
  /** For type 1: byte offset in file. For type 2: object number of the containing ObjStm. */
  field2: number;
  /** For type 1: generation. For type 2: exact slot index within ObjStm. */
  field3: number;
}

interface IndirectRef {
  objNum: number;
  genNum: number;
}

interface DecodedObjStm {
  firstOffset: number;
  offsets: Array<{ id: number; relOffset: number }>;
  bytes: Uint8Array;
}

export interface PdfValidationOptions {
  maxReads?: number;
  maxTreeNodes?: number;
  maxXrefRows?: number;
  maxInflateTotal?: number;
  maxStreamInflateBytes?: number;
  /** When true (HTTP Worker routes), enforce shared isolate-wide concurrent validation admission control. */
  isolatePooled?: boolean;
}

let activeIsolateValidations = 0;
const MAX_ISOLATE_CONCURRENT_VALIDATIONS = 3;

interface ValidationContext {
  readRange: BoundedRangeReader;
  sizeBytes: number;
  maxReads: number;
  maxTreeNodes: number;
  maxXrefRows: number;
  maxInflateTotal: number;
  maxStreamInflateBytes: number;
  reads: number;
  nodes: number;
  inflatedBytes: number;
  totalXrefRows: number;
  budgetExceeded: boolean;
  isEncrypted: boolean;
  resolveDepth: number;
  decodingObjStms: Set<number>;
  objStmCache: Map<number, DecodedObjStm | null>;
  readCache: Array<{ start: number; end: number; data: Uint8Array }>;
}

const latin1 = new TextDecoder('latin1');

function decodeLatin1(bytes: Uint8Array): string {
  return latin1.decode(bytes);
}

async function boundedRead(ctx: ValidationContext, offset: number, length: number): Promise<Uint8Array | null> {
  const reqStart = Math.max(0, Math.min(ctx.sizeBytes, offset));
  const reqEnd = Math.max(reqStart, Math.min(ctx.sizeBytes, reqStart + length));
  if (reqStart >= reqEnd) return new Uint8Array(0);

  // Check small 8-slot 64 KiB read-window cache so adjacent /Page objects share a single R2 Range read!
  for (let i = ctx.readCache.length - 1; i >= 0; i--) {
    const slot = ctx.readCache[i];
    if (reqStart >= slot.start && reqEnd <= slot.end) {
      return slot.data.subarray(reqStart - slot.start, reqEnd - slot.start);
    }
  }

  if (ctx.reads >= ctx.maxReads) {
    ctx.budgetExceeded = true;
    return null;
  }
  ctx.reads++;

  // For small object reads (<= READ_WINDOW_SIZE), fetch a 64 KiB window so nearby objects hit cache!
  const fetchLen =
    length <= READ_WINDOW_SIZE ? Math.min(READ_WINDOW_SIZE, ctx.sizeBytes - reqStart) : reqEnd - reqStart;
  const fetched = await ctx.readRange(reqStart, fetchLen);
  if (fetched.byteLength <= READ_WINDOW_SIZE && fetched.byteLength > 0) {
    if (ctx.readCache.length >= MAX_READ_CACHE_SLOTS) {
      ctx.readCache.shift();
    }
    ctx.readCache.push({ start: reqStart, end: reqStart + fetched.byteLength, data: fetched });
  }
  const actualEnd = Math.min(fetched.byteLength, reqEnd - reqStart);
  return fetched.subarray(0, actualEnd);
}

function isPdfWhitespace(ch: string): boolean {
  return ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' || ch === '\f' || ch === '\0';
}

function isPdfDelimiter(ch: string): boolean {
  return (
    ch === '(' ||
    ch === ')' ||
    ch === '<' ||
    ch === '>' ||
    ch === '[' ||
    ch === ']' ||
    ch === '{' ||
    ch === '}' ||
    ch === '/' ||
    ch === '%'
  );
}

function skipWsAndComments(text: string, idx: number): number {
  let i = idx;
  while (i < text.length) {
    const ch = text[i];
    if (isPdfWhitespace(ch)) {
      i++;
    } else if (ch === '%') {
      while (i < text.length && text[i] !== '\n' && text[i] !== '\r') i++;
    } else {
      break;
    }
  }
  return i;
}

function scanPdfValue(text: string, startIdx: number): { raw: string; end: number } | null {
  const i0 = skipWsAndComments(text, startIdx);
  if (i0 >= text.length) return null;
  const ch = text[i0];

  if (ch === '(') {
    let depth = 1;
    let i = i0 + 1;
    while (i < text.length && depth > 0) {
      if (text[i] === '\\') {
        i += 2;
        continue;
      }
      if (text[i] === '(') depth++;
      else if (text[i] === ')') depth--;
      i++;
    }
    return { raw: text.slice(i0, i), end: i };
  }

  if (ch === '<' && text[i0 + 1] === '<') {
    let depth = 1;
    let i = i0 + 2;
    while (i < text.length && depth > 0) {
      if (text[i] === '(') {
        const s = scanPdfValue(text, i);
        if (!s) return null;
        i = s.end;
        continue;
      }
      if (text[i] === '%') {
        while (i < text.length && text[i] !== '\n' && text[i] !== '\r') i++;
        continue;
      }
      if (text[i] === '<' && text[i + 1] === '<') {
        depth++;
        i += 2;
      } else if (text[i] === '<') {
        // Hexadecimal string `<...>` — consume through its matching `>` so a hex string
        // immediately followed by `>` is NEVER misread as a dictionary close `>>`!
        const closeHex = text.indexOf('>', i + 1);
        if (closeHex < 0) return null;
        i = closeHex + 1;
      } else if (text[i] === '>' && text[i + 1] === '>') {
        depth--;
        i += 2;
      } else {
        i++;
      }
    }
    if (depth !== 0) return null;
    return { raw: text.slice(i0, i), end: i };
  }

  if (ch === '<') {
    const close = text.indexOf('>', i0 + 1);
    if (close < 0) return null;
    return { raw: text.slice(i0, close + 1), end: close + 1 };
  }

  if (ch === '[') {
    let depth = 1;
    let i = i0 + 1;
    while (i < text.length && depth > 0) {
      if (text[i] === '(') {
        const s = scanPdfValue(text, i);
        if (!s) return null;
        i = s.end;
        continue;
      }
      if (text[i] === '%') {
        while (i < text.length && text[i] !== '\n' && text[i] !== '\r') i++;
        continue;
      }
      if (text[i] === '[') depth++;
      else if (text[i] === ']') depth--;
      i++;
    }
    if (depth !== 0) return null;
    return { raw: text.slice(i0, i), end: i };
  }

  if (ch === '/') {
    let i = i0 + 1;
    while (i < text.length && !isPdfWhitespace(text[i]) && !isPdfDelimiter(text[i])) i++;
    return { raw: text.slice(i0, i), end: i };
  }

  let i = i0;
  while (i < text.length && !isPdfWhitespace(text[i]) && !isPdfDelimiter(text[i])) i++;
  const firstTok = text.slice(i0, i);
  if (/^\d+$/.test(firstTok)) {
    const j1 = skipWsAndComments(text, i);
    let k1 = j1;
    while (k1 < text.length && !isPdfWhitespace(text[k1]) && !isPdfDelimiter(text[k1])) k1++;
    const secondTok = text.slice(j1, k1);
    if (/^\d+$/.test(secondTok)) {
      const j2 = skipWsAndComments(text, k1);
      let k2 = j2;
      while (k2 < text.length && !isPdfWhitespace(text[k2]) && !isPdfDelimiter(text[k2])) k2++;
      if (text.slice(j2, k2) === 'R') {
        return { raw: `${firstTok} ${secondTok} R`, end: k2 };
      }
    }
  }
  return { raw: firstTok, end: i };
}

function extractBalancedPdfDict(
  text: string,
  fromIndex = 0
): { inner: string; start: number; end: number } | null {
  let i = fromIndex;
  while (i < text.length) {
    i = skipWsAndComments(text, i);
    if (i >= text.length) return null;
    if (text[i] === '(') {
      const s = scanPdfValue(text, i);
      i = s ? s.end : i + 1;
      continue;
    }
    if (text[i] === '<' && text[i + 1] === '<') {
      const scanned = scanPdfValue(text, i);
      if (!scanned) return null;
      return {
        inner: scanned.raw.slice(2, -2),
        start: i,
        end: scanned.end,
      };
    }
    i++;
  }
  return null;
}

function decodePdfName(raw: string): string {
  if (!raw.startsWith('/') || !raw.includes('#')) return raw;
  return (
    '/' +
    raw.slice(1).replace(/#([0-9A-Fa-f]{2})/g, (_m, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCharCode(code) : _m;
    })
  );
}

function parseTopLevelPdfDict(dictInner: string): Map<string, string> {
  const map = new Map<string, string>();
  let i = 0;
  while (i < dictInner.length) {
    i = skipWsAndComments(dictInner, i);
    if (i >= dictInner.length) break;
    if (dictInner[i] !== '/') {
      const skipped = scanPdfValue(dictInner, i);
      if (!skipped || skipped.end <= i) break;
      i = skipped.end;
      continue;
    }
    const keyTok = scanPdfValue(dictInner, i);
    if (!keyTok) break;
    i = keyTok.end;
    const valTok = scanPdfValue(dictInner, i);
    if (!valTok) break;
    i = valTok.end;
    const key = decodePdfName(keyTok.raw);
    const valTrimmed = valTok.raw.trim();
    const val = valTrimmed.startsWith('/') ? decodePdfName(valTrimmed) : valTrimmed;
    if (!map.has(key)) {
      map.set(key, val);
    }
  }
  return map;
}

function parseIndirectRef(val: string | undefined): IndirectRef | null {
  if (!val) return null;
  const m = val.match(/^(\d+)\s+(\d+)\s+R$/);
  if (!m) return null;
  return { objNum: Number(m[1]), genNum: Number(m[2]) };
}

function parseDirectNonNegInt(val: string | undefined): number | null {
  if (!val || !/^[+-]?\d+$/.test(val)) return null;
  const n = Number(val);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

function parseIndirectRefArray(
  val: string | undefined,
  maxRefs = MAX_TREE_NODES_TOTAL
): { refs: IndirectRef[]; truncated: boolean; invalid: boolean } {
  if (!val || !val.startsWith('[') || !val.endsWith(']')) {
    return { refs: [], truncated: false, invalid: true };
  }
  const inner = val.slice(1, -1);
  const refs: IndirectRef[] = [];
  let i = 0;
  while (i < inner.length) {
    const nextNonWs = skipWsAndComments(inner, i);
    if (nextNonWs >= inner.length) break;
    if (refs.length >= maxRefs) {
      return { refs, truncated: true, invalid: false };
    }
    const tok = scanPdfValue(inner, nextNonWs);
    if (!tok || tok.end <= nextNonWs) {
      return { refs, truncated: false, invalid: true };
    }
    i = tok.end;
    const ref = parseIndirectRef(tok.raw.trim());
    if (!ref) {
      // Every member of /Kids MUST be a valid indirect reference (Codex P1 #6)
      return { refs, truncated: false, invalid: true };
    }
    refs.push(ref);
  }
  return { refs, truncated: false, invalid: false };
}

function parseIntArray(val: string | undefined, ctx?: ValidationContext): number[] | null {
  if (!val || !val.startsWith('[') || !val.endsWith(']')) return null;
  const inner = val.slice(1, -1);
  const nums: number[] = [];
  let i = 0;
  while (i < inner.length) {
    const nextNonWs = skipWsAndComments(inner, i);
    if (nextNonWs >= inner.length) break;
    if (nums.length >= 256) {
      if (ctx) ctx.budgetExceeded = true;
      return null;
    }
    const tok = scanPdfValue(inner, nextNonWs);
    if (!tok || tok.end <= nextNonWs) break;
    i = tok.end;
    const n = parseDirectNonNegInt(tok.raw.trim());
    if (n === null) return null;
    nums.push(n);
  }
  return nums;
}

/**
 * Verify that `endstream` and `endobj` appear at the exact structural boundary right after `dataEnd`.
 * If the bounded read chunk ends before those tokens can be checked, marks `ctx.budgetExceeded = true` (inconclusive).
 */
function verifyStreamClosingBoundary(
  ctx: ValidationContext,
  text: string,
  dataEnd: number,
  chunkWasCapped: boolean
): boolean {
  const afterData = skipWsAndComments(text, dataEnd);
  if (afterData + 9 > text.length) {
    if (chunkWasCapped) ctx.budgetExceeded = true;
    return false;
  }
  if (!text.startsWith('endstream', afterData)) return false;
  const afterEndStreamKeyword = afterData + 9;
  if (
    afterEndStreamKeyword < text.length &&
    !isPdfWhitespace(text[afterEndStreamKeyword]) &&
    !isPdfDelimiter(text[afterEndStreamKeyword])
  ) {
    return false;
  }
  const afterEndStream = skipWsAndComments(text, afterEndStreamKeyword);
  if (afterEndStream + 6 > text.length) {
    if (chunkWasCapped) ctx.budgetExceeded = true;
    return false;
  }
  if (!text.startsWith('endobj', afterEndStream)) return false;
  const afterEndObj = afterEndStream + 6;
  if (afterEndObj >= text.length) {
    if (chunkWasCapped) {
      ctx.budgetExceeded = true;
      return false;
    }
    return true;
  }
  if (!isPdfWhitespace(text[afterEndObj]) && !isPdfDelimiter(text[afterEndObj])) {
    return false;
  }
  return true;
}

async function inflateBounded(ctx: ValidationContext, compressed: Uint8Array): Promise<Uint8Array | null> {
  const remainingTotal = ctx.maxInflateTotal - ctx.inflatedBytes;
  if (remainingTotal <= 0) {
    ctx.budgetExceeded = true;
    return null;
  }
  const maxOut = Math.min(ctx.maxStreamInflateBytes, remainingTotal);
  try {
    const ds = new DecompressionStream('deflate');
    const writer = ds.writable.getWriter();
    const copyForStream = new Uint8Array(compressed.byteLength);
    copyForStream.set(compressed);
    const writePromise = writer.write(copyForStream).then(() => writer.close()).catch(() => {});
    const reader = ds.readable.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxOut) {
        ctx.budgetExceeded = true;
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
    await writePromise;
    ctx.inflatedBytes += total;
    const out = new Uint8Array(total);
    let pos = 0;
    for (const c of chunks) {
      out.set(c, pos);
      pos += c.byteLength;
    }
    return out;
  } catch {
    return null;
  }
}

function unfilterPngPredictor(data: Uint8Array, columns: number): Uint8Array | null {
  const rowStride = columns + 1;
  if (columns <= 0 || data.byteLength === 0 || data.byteLength % rowStride !== 0) return null;
  const rows = data.byteLength / rowStride;
  const out = new Uint8Array(rows * columns);
  for (let r = 0; r < rows; r++) {
    const filter = data[r * rowStride];
    const srcBase = r * rowStride + 1;
    const dstBase = r * columns;
    const prevBase = (r - 1) * columns;
    for (let c = 0; c < columns; c++) {
      const raw = data[srcBase + c];
      const left = c > 0 ? out[dstBase + c - 1] : 0;
      const up = r > 0 ? out[prevBase + c] : 0;
      const upLeft = r > 0 && c > 0 ? out[prevBase + c - 1] : 0;
      let val = raw;
      if (filter === 0) val = raw;
      else if (filter === 1) val = (raw + left) & 0xff;
      else if (filter === 2) val = (raw + up) & 0xff;
      else if (filter === 3) val = (raw + ((left + up) >> 1)) & 0xff;
      else if (filter === 4) {
        const p = left + up - upLeft;
        const pa = Math.abs(p - left);
        const pb = Math.abs(p - up);
        const pc = Math.abs(p - upLeft);
        const pr = pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
        val = (raw + pr) & 0xff;
      } else {
        return null;
      }
      out[dstBase + c] = val;
    }
  }
  return out;
}

function readBigEndianUint(buf: Uint8Array, offset: number, width: number): number {
  let v = 0;
  for (let i = 0; i < width; i++) {
    v = v * 256 + buf[offset + i];
  }
  return v;
}

/**
 * Parse a classic `xref` table spanning up to `MAX_XREF_CHUNKS_PER_SECTION` bounded chunks.
 * Retains free (`f`) entries as tombstones (`type: 0`) so older `/Prev` revisions cannot resurrect
 * freed objects, and counts ALL declared rows (live, free, and duplicate) against `MAX_XREF_ROWS_TOTAL`.
 */
async function readAndParseClassicXrefSection(
  ctx: ValidationContext,
  startOffset: number,
  initialChunkText: string,
  entries: Map<number, XrefEntry>
): Promise<{
  rootRef: IndirectRef | null;
  prevOffset: number | null;
  xrefStmOffset: number | null;
  ok: boolean;
}> {
  let combined = initialChunkText;
  let bytesRead = initialChunkText.length;

  // Keep reading bounded chunks until `trailer` and its dictionary closing `>>` are present
  for (let chunkIdx = 1; chunkIdx < MAX_XREF_CHUNKS_PER_SECTION; chunkIdx++) {
    const tIdx = combined.indexOf('trailer');
    if (tIdx >= 0 && extractBalancedPdfDict(combined, tIdx + 7)) {
      break;
    }
    const nextPos = startOffset + bytesRead;
    if (nextPos >= ctx.sizeBytes) break;
    const more = await boundedRead(ctx, nextPos, Math.min(MAX_XREF_CHUNK, ctx.sizeBytes - nextPos));
    if (!more || more.byteLength === 0) break;
    combined += decodeLatin1(more);
    bytesRead += more.byteLength;
  }

  const lines = combined.split(/\r\n|\n|\r/);
  let i = 0;
  while (i < lines.length && lines[i].trim() !== 'xref') i++;
  if (i < lines.length && lines[i].trim() === 'xref') i++;

  let sawTrailer = false;
  let trailerLineIdx = -1;
  while (i < lines.length) {
    const line = lines[i].trim();
    if (!line) {
      i++;
      continue;
    }
    if (line === 'trailer' || /^trailer(?:\s|<<|%)/.test(line)) {
      sawTrailer = true;
      trailerLineIdx = i;
      break;
    }
    const secMatch = line.match(/^(\d+)\s+(\d+)$/);
    if (!secMatch) {
      // Malformed subsection header inside classic xref table -> definitive failure (NEVER skip to a later trailer!)
      if (i === lines.length - 1 && startOffset + bytesRead < ctx.sizeBytes) {
        ctx.budgetExceeded = true;
      }
      return { rootRef: null, prevOffset: null, xrefStmOffset: null, ok: false };
    }
    const startObj = Number(secMatch[1]);
    const count = Number(secMatch[2]);
    if (ctx.totalXrefRows + count > ctx.maxXrefRows) {
      ctx.budgetExceeded = true;
      return { rootRef: null, prevOffset: null, xrefStmOffset: null, ok: false };
    }
    ctx.totalXrefRows += count;
    i++;
    for (let k = 0; k < count; k++, i++) {
      if (i >= lines.length) {
        if (startOffset + bytesRead < ctx.sizeBytes) {
          ctx.budgetExceeded = true;
        }
        return { rootRef: null, prevOffset: null, xrefStmOffset: null, ok: false };
      }
      const entryLine = lines[i].trim();
      const em = entryLine.match(/^(\d{10})\s+(\d{5})\s+([nf])$/);
      if (!em) {
        if (i === lines.length - 1 && startOffset + bytesRead < ctx.sizeBytes) {
          ctx.budgetExceeded = true;
          return { rootRef: null, prevOffset: null, xrefStmOffset: null, ok: false };
        }
        return { rootRef: null, prevOffset: null, xrefStmOffset: null, ok: false };
      }
      const objNum = startObj + k;
      if (!entries.has(objNum)) {
        if (em[3] === 'n') {
          entries.set(objNum, { type: 1, field2: Number(em[1]), field3: Number(em[2]) });
        } else {
          // Retain free entry as tombstone so /Prev cannot resurrect a freed object!
          entries.set(objNum, { type: 0, field2: 0, field3: 0 });
        }
      }
    }
  }

  if (!sawTrailer) {
    if (startOffset + bytesRead < ctx.sizeBytes) {
      ctx.budgetExceeded = true;
    }
    return { rootRef: null, prevOffset: null, xrefStmOffset: null, ok: false };
  }

  // Parse the trailer dictionary strictly from the exact parser position (`trailerLineIdx`) onward!
  const trailerRegion = lines.slice(trailerLineIdx).join('\n').trimStart();
  const trailerDictStart = skipWsAndComments(trailerRegion, 7);
  if (trailerDictStart >= trailerRegion.length) {
    if (startOffset + bytesRead < ctx.sizeBytes) ctx.budgetExceeded = true;
    return { rootRef: null, prevOffset: null, xrefStmOffset: null, ok: false };
  }
  if (trailerRegion[trailerDictStart] !== '<' || trailerRegion[trailerDictStart + 1] !== '<') {
    return { rootRef: null, prevOffset: null, xrefStmOffset: null, ok: false };
  }
  const trailerDictObj = extractBalancedPdfDict(trailerRegion, trailerDictStart);
  if (!trailerDictObj || trailerDictObj.start !== trailerDictStart) {
    if (startOffset + bytesRead < ctx.sizeBytes) {
      ctx.budgetExceeded = true;
      return { rootRef: null, prevOffset: null, xrefStmOffset: null, ok: false };
    }
    return { rootRef: null, prevOffset: null, xrefStmOffset: null, ok: false };
  }
  const trailerMap = parseTopLevelPdfDict(trailerDictObj.inner);
  if (trailerMap.has('/Encrypt')) ctx.isEncrypted = true;
  return {
    rootRef: parseIndirectRef(trailerMap.get('/Root')),
    prevOffset: parseDirectNonNegInt(trailerMap.get('/Prev')),
    xrefStmOffset: parseDirectNonNegInt(trailerMap.get('/XRefStm')),
    ok: true,
  };
}

function unwrapSingleDecodeParms(raw: string | undefined): { kind: 'none' | 'dict' | 'unsupported'; dictInner?: string } {
  if (!raw) return { kind: 'none' };
  const t = raw.trim();
  if (t === 'null') return { kind: 'none' };
  if (t.startsWith('<<') && t.endsWith('>>')) {
    return { kind: 'dict', dictInner: t.slice(2, -2) };
  }
  if (t.startsWith('[') && t.endsWith(']')) {
    const inner = t.slice(1, -1).trim();
    if (!inner || inner === 'null') return { kind: 'none' };
    if (inner.startsWith('<<') && inner.endsWith('>>')) {
      const scanned = scanPdfValue(inner, 0);
      if (scanned && skipWsAndComments(inner, scanned.end) >= inner.length) {
        return { kind: 'dict', dictInner: inner.slice(2, -2) };
      }
    }
  }
  return { kind: 'unsupported' };
}

function isSupportedFlateFilter(filterVal: string | undefined): 'none' | 'flate' | 'unsupported' {
  if (!filterVal) return 'none';
  const norm = filterVal.startsWith('/') ? decodePdfName(filterVal) : filterVal;
  if (norm === '/FlateDecode') return 'flate';
  const arrMatch = norm.match(/^\[\s*(\/[^\s\]]+)\s*\]$/);
  if (arrMatch && decodePdfName(arrMatch[1]) === '/FlateDecode') return 'flate';
  return 'unsupported';
}

async function parseXrefStream(
  ctx: ValidationContext,
  startOffset: number,
  initialBytes: Uint8Array,
  entries: Map<number, XrefEntry>
): Promise<{ rootRef: IndirectRef | null; prevOffset: number | null; ok: boolean }> {
  let rawBytes = initialBytes;
  let text = decodeLatin1(rawBytes);
  // Require verified indirect-object header at offset 0 and dictionary immediately following it!
  const hdrMatch = text.match(/^\s*\d+\s+\d+\s+obj\b/);
  if (!hdrMatch) return { rootRef: null, prevOffset: null, ok: false };
  const dictStart = skipWsAndComments(text, hdrMatch[0].length);
  if (text[dictStart] !== '<' || text[dictStart + 1] !== '<') {
    return { rootRef: null, prevOffset: null, ok: false };
  }
  const dictObj = extractBalancedPdfDict(text, dictStart);
  if (!dictObj || dictObj.start !== dictStart) {
    if (rawBytes.byteLength >= MAX_XREF_CHUNK) ctx.budgetExceeded = true;
    return { rootRef: null, prevOffset: null, ok: false };
  }
  const dictMap = parseTopLevelPdfDict(dictObj.inner);
  if (dictMap.get('/Type') !== '/XRef') {
    return { rootRef: null, prevOffset: null, ok: false };
  }
  if (dictMap.has('/Encrypt')) ctx.isEncrypted = true;

  const sizeVal = parseDirectNonNegInt(dictMap.get('/Size'));
  const wArr = parseIntArray(dictMap.get('/W'));
  if (sizeVal === null || !wArr || wArr.length !== 3) {
    return { rootRef: null, prevOffset: null, ok: false };
  }

  const [w1, w2, w3] = wArr;
  const rowWidth = w1 + w2 + w3;
  if (rowWidth <= 0 || rowWidth > 24 || w1 > 4 || w2 > 8 || w3 > 4) {
    return { rootRef: null, prevOffset: null, ok: false };
  }

  // Require `stream` token IMMEDIATELY after the dictionary closing `>>` (never crossing object boundaries!)
  const afterDict = skipWsAndComments(text, dictObj.end);
  if (!text.startsWith('stream', afterDict)) {
    return { rootRef: null, prevOffset: null, ok: false };
  }
  let dataStart = afterDict + 6;
  if (rawBytes[dataStart] === 0x0d && rawBytes[dataStart + 1] === 0x0a) dataStart += 2;
  else if (rawBytes[dataStart] === 0x0a || rawBytes[dataStart] === 0x0d) dataStart += 1;
  else return { rootRef: null, prevOffset: null, ok: false };

  const declaredLenVal = dictMap.get('/Length');
  const declaredLen = parseDirectNonNegInt(declaredLenVal);
  if (declaredLen === null) {
    // Indirect /Length reference cannot be resolved without further dereferencing -> inconclusive rather than substring scan!
    if (parseIndirectRef(declaredLenVal)) ctx.budgetExceeded = true;
    return { rootRef: null, prevOffset: null, ok: false };
  }
  // Read up to 4 KiB past declared stream end so legal whitespace/comments before `endstream`/`endobj` fit cleanly,
  // and NEVER decode the binary XRef payload itself into a JS string (cuts peak isolate RAM in half!).
  const tailWindow = 4096;
  const neededBytes = dataStart + declaredLen + tailWindow;
  const maxAllowedStream = Math.min(ctx.maxInflateTotal, 16 * 1024 * 1024);
  if (declaredLen > maxAllowedStream || startOffset + dataStart + declaredLen > ctx.sizeBytes) {
    if (declaredLen > maxAllowedStream) ctx.budgetExceeded = true;
    return { rootRef: null, prevOffset: null, ok: false };
  }
  const targetLen = Math.min(neededBytes, ctx.sizeBytes - startOffset);
  if (rawBytes.byteLength < targetLen) {
    // Bounded multi-chunk streaming read for valid large XRef streams AND/OR closing `endstream`/`endobj` window!
    const parts: Uint8Array[] = [rawBytes];
    let fetchedLen = rawBytes.byteLength;
    while (fetchedLen < targetLen) {
      const nextChunk = await boundedRead(
        ctx,
        startOffset + fetchedLen,
        Math.min(MAX_XREF_CHUNK, targetLen - fetchedLen)
      );
      if (!nextChunk || nextChunk.byteLength === 0) {
        ctx.budgetExceeded = true;
        return { rootRef: null, prevOffset: null, ok: false };
      }
      parts.push(nextChunk);
      fetchedLen += nextChunk.byteLength;
    }
    const merged = new Uint8Array(fetchedLen);
    let pos = 0;
    for (const p of parts) {
      merged.set(p, pos);
      pos += p.byteLength;
    }
    rawBytes = merged;
  }
  const dataEnd = dataStart + declaredLen;
  if (dataEnd <= dataStart || dataEnd > rawBytes.byteLength) {
    return { rootRef: null, prevOffset: null, ok: false };
  }
  const closingEnd = Math.min(rawBytes.byteLength, dataEnd + tailWindow);
  const chunkWasCapped = startOffset + closingEnd < ctx.sizeBytes;
  const closingSlice = rawBytes.subarray(dataEnd, closingEnd);
  const closingText = decodeLatin1(closingSlice);
  if (!verifyStreamClosingBoundary(ctx, closingText, 0, chunkWasCapped)) {
    return { rootRef: null, prevOffset: null, ok: false };
  }

  let streamBytes: Uint8Array = rawBytes.subarray(dataStart, dataEnd);
  const filterKind = isSupportedFlateFilter(dictMap.get('/Filter'));
  if (filterKind === 'unsupported') {
    // Legal PDF encoding we do not decode -> inconclusive (never destructively quarantine!)
    ctx.budgetExceeded = true;
    return { rootRef: null, prevOffset: null, ok: false };
  }
  if (filterKind === 'flate') {
    const inflated = await inflateBounded(ctx, streamBytes);
    if (!inflated) return { rootRef: null, prevOffset: null, ok: false };
    streamBytes = inflated;
  }

  const decodeParms = unwrapSingleDecodeParms(dictMap.get('/DecodeParms'));
  if (decodeParms.kind === 'dict' && decodeParms.dictInner !== undefined) {
    const parmsMap = parseTopLevelPdfDict(decodeParms.dictInner);
    const predictor = parseDirectNonNegInt(parmsMap.get('/Predictor')) ?? 1;
    const colors = parseDirectNonNegInt(parmsMap.get('/Colors')) ?? 1;
    const bpc = parseDirectNonNegInt(parmsMap.get('/BitsPerComponent')) ?? 8;
    if (predictor >= 10 && predictor <= 15) {
      // PDF 32000-1 §7.4.4.4: PNG predictor stride depends on /Colors and /BitsPerComponent;
      // classify non-default /Colors != 1 or /BitsPerComponent != 8 as inconclusive rather than misdecoding!
      if (colors !== 1 || bpc !== 8) {
        ctx.budgetExceeded = true;
        return { rootRef: null, prevOffset: null, ok: false };
      }
      // ISO 32000-1 Table 8: /Columns defaults to 1 when omitted (NOT rowWidth!)
      const cols = parseDirectNonNegInt(parmsMap.get('/Columns')) ?? 1;
      const unfiltered = unfilterPngPredictor(streamBytes, cols);
      if (!unfiltered) return { rootRef: null, prevOffset: null, ok: false };
      streamBytes = unfiltered;
    } else if (predictor !== 1) {
      // Legal predictor we do not decode (e.g. TIFF predictor 2) -> inconclusive!
      ctx.budgetExceeded = true;
      return { rootRef: null, prevOffset: null, ok: false };
    }
  } else if (decodeParms.kind === 'unsupported') {
    ctx.budgetExceeded = true;
    return { rootRef: null, prevOffset: null, ok: false };
  }

  const ranges: Array<[number, number]> = [];
  const indexVal = dictMap.get('/Index');
  if (indexVal) {
    const nums = parseIntArray(indexVal, ctx);
    if (!nums || nums.length < 2 || nums.length % 2 !== 0) {
      return { rootRef: null, prevOffset: null, ok: false };
    }
    for (let idx = 0; idx + 1 < nums.length; idx += 2) {
      ranges.push([nums[idx], nums[idx + 1]]);
    }
  } else {
    ranges.push([0, sizeVal]);
  }

  // Count ALL declared rows (free, live, and duplicate) against shared budget AND verify stream has enough bytes!
  let declaredRows = 0;
  for (const [, count] of ranges) {
    declaredRows += count;
    if (ctx.totalXrefRows + declaredRows > ctx.maxXrefRows) {
      ctx.budgetExceeded = true;
      return { rootRef: null, prevOffset: null, ok: false };
    }
  }
  if (declaredRows * rowWidth > streamBytes.byteLength) {
    return { rootRef: null, prevOffset: null, ok: false };
  }
  ctx.totalXrefRows += declaredRows;

  let cursor = 0;
  for (const [startObj, count] of ranges) {
    for (let k = 0; k < count; k++) {
      const f1 = w1 === 0 ? 1 : readBigEndianUint(streamBytes, cursor, w1);
      const f2 = w2 === 0 ? 0 : readBigEndianUint(streamBytes, cursor + w1, w2);
      const f3 = w3 === 0 ? 0 : readBigEndianUint(streamBytes, cursor + w1 + w2, w3);
      cursor += rowWidth;
      const objNum = startObj + k;
      if (!entries.has(objNum)) {
        if (f1 === 1 || f1 === 2) {
          entries.set(objNum, { type: f1, field2: f2, field3: f3 });
        } else {
          // ISO 32000-1 §7.5.8.3: BOTH type 0 (free) AND any unrecognized type MUST be treated as null,
          // masking older entries in `/Prev` revisions so freed/superseded objects can NEVER be revived!
          entries.set(objNum, { type: 0, field2: 0, field3: 0 });
        }
      }
    }
  }

  return {
    rootRef: parseIndirectRef(dictMap.get('/Root')),
    prevOffset: parseDirectNonNegInt(dictMap.get('/Prev')),
    ok: true,
  };
}

async function getDecodedObjStm(
  ctx: ValidationContext,
  entries: Map<number, XrefEntry>,
  stmObjNum: number
): Promise<DecodedObjStm | null> {
  if (ctx.decodingObjStms.has(stmObjNum)) {
    // Reject cyclic /Length or object-stream self-reference before unbounded recursion!
    return null;
  }
  if (ctx.objStmCache.has(stmObjNum)) {
    const hit = ctx.objStmCache.get(stmObjNum) ?? null;
    // Refresh LRU recency order
    ctx.objStmCache.delete(stmObjNum);
    ctx.objStmCache.set(stmObjNum, hit);
    return hit;
  }
  ctx.decodingObjStms.add(stmObjNum);
  try {
    return await getDecodedObjStmInner(ctx, entries, stmObjNum);
  } finally {
    ctx.decodingObjStms.delete(stmObjNum);
  }
}

async function getDecodedObjStmInner(
  ctx: ValidationContext,
  entries: Map<number, XrefEntry>,
  stmObjNum: number
): Promise<DecodedObjStm | null> {
  // Small LRU eviction instead of hard-failing on the 25th distinct ObjStm (re-reads still charge maxReads & maxInflateTotal!)
  if (ctx.objStmCache.size >= MAX_CACHED_OBJSTMS) {
    const oldestKey = ctx.objStmCache.keys().next().value;
    if (oldestKey !== undefined) {
      ctx.objStmCache.delete(oldestKey);
    }
  }

  const stmEntry = entries.get(stmObjNum);
  if (!stmEntry || stmEntry.type !== 1 || stmEntry.field3 !== 0 || stmEntry.field2 < 0 || stmEntry.field2 >= ctx.sizeBytes) {
    ctx.objStmCache.set(stmObjNum, null);
    return null;
  }

  const stmRaw = await boundedRead(ctx, stmEntry.field2, Math.min(MAX_OBJSTM_CHUNK, ctx.sizeBytes - stmEntry.field2));
  if (!stmRaw) return null;

  const stmText = decodeLatin1(stmRaw);
  // Compare object & generation numbers numerically so valid zero-padded PDF headers (`001 000 obj`) match!
  const hdrMatch = stmText.match(/^\s*(\d+)\s+(\d+)\s+obj\b/);
  if (!hdrMatch || Number(hdrMatch[1]) !== stmObjNum || Number(hdrMatch[2]) !== 0) {
    ctx.objStmCache.set(stmObjNum, null);
    return null;
  }

  const dictStart = skipWsAndComments(stmText, hdrMatch[0].length);
  if (stmText[dictStart] !== '<' || stmText[dictStart + 1] !== '<') {
    ctx.objStmCache.set(stmObjNum, null);
    return null;
  }
  const stmDictObj = extractBalancedPdfDict(stmText, dictStart);
  if (!stmDictObj || stmDictObj.start !== dictStart) {
    if (stmRaw.byteLength >= MAX_OBJSTM_CHUNK) ctx.budgetExceeded = true;
    else ctx.objStmCache.set(stmObjNum, null);
    return null;
  }
  const stmDictMap = parseTopLevelPdfDict(stmDictObj.inner);
  if (stmDictMap.get('/Type') !== '/ObjStm') {
    ctx.objStmCache.set(stmObjNum, null);
    return null;
  }

  const nCount = parseDirectNonNegInt(stmDictMap.get('/N'));
  const firstOffset = parseDirectNonNegInt(stmDictMap.get('/First'));
  if (nCount === null || firstOffset === null) {
    ctx.objStmCache.set(stmObjNum, null);
    return null;
  }
  if (nCount > 8192) {
    ctx.budgetExceeded = true;
    return null;
  }

  const afterDict = skipWsAndComments(stmText, stmDictObj.end);
  if (!stmText.startsWith('stream', afterDict)) {
    ctx.objStmCache.set(stmObjNum, null);
    return null;
  }
  let dataStart = afterDict + 6;
  if (stmRaw[dataStart] === 0x0d && stmRaw[dataStart + 1] === 0x0a) dataStart += 2;
  else if (stmRaw[dataStart] === 0x0a || stmRaw[dataStart] === 0x0d) dataStart += 1;
  else {
    ctx.objStmCache.set(stmObjNum, null);
    return null;
  }

  // ISO 32000-1 §7.5.7 forbids a stream's indirect /Length from residing inside an object stream (`type === 2`)!
  const rawLenVal = stmDictMap.get('/Length');
  const lenRef = parseIndirectRef(rawLenVal);
  if (lenRef) {
    const lenEntry = entries.get(lenRef.objNum);
    if (!lenEntry || lenEntry.type !== 1) {
      ctx.objStmCache.set(stmObjNum, null);
      return null;
    }
  }
  const declaredLen = await resolveDirectOrIndirectInt(ctx, entries, rawLenVal);
  if (declaredLen === null) {
    if (!ctx.budgetExceeded) ctx.objStmCache.set(stmObjNum, null);
    return null;
  }
  const chunkWasCapped = stmRaw.byteLength >= MAX_OBJSTM_CHUNK;
  if (dataStart + declaredLen > stmRaw.byteLength) {
    if (chunkWasCapped) ctx.budgetExceeded = true;
    else ctx.objStmCache.set(stmObjNum, null);
    return null;
  }
  const dataEnd = dataStart + declaredLen;
  if (dataEnd <= dataStart) {
    ctx.objStmCache.set(stmObjNum, null);
    return null;
  }
  if (!verifyStreamClosingBoundary(ctx, stmText, dataEnd, chunkWasCapped)) {
    if (!ctx.budgetExceeded) ctx.objStmCache.set(stmObjNum, null);
    return null;
  }

  let decodedBytes: Uint8Array = stmRaw.subarray(dataStart, dataEnd);
  const filterKind = isSupportedFlateFilter(stmDictMap.get('/Filter'));
  if (filterKind === 'unsupported') {
    ctx.budgetExceeded = true;
    return null;
  }
  if (filterKind === 'flate') {
    // Encrypted PDFs encrypt object streams before/after Flate; classify unsupported encrypted ObjStm as inconclusive
    // so permissions-restricted readable PDFs are NEVER destructively quarantined!
    if (ctx.isEncrypted) {
      ctx.budgetExceeded = true;
      return null;
    }
    const inflated = await inflateBounded(ctx, decodedBytes);
    if (!inflated) {
      if (!ctx.budgetExceeded) ctx.objStmCache.set(stmObjNum, null);
      return null;
    }
    decodedBytes = inflated;
  } else if (ctx.isEncrypted) {
    ctx.budgetExceeded = true;
    return null;
  }
  const objStmParms = unwrapSingleDecodeParms(stmDictMap.get('/DecodeParms'));
  if (objStmParms.kind === 'dict' && objStmParms.dictInner !== undefined) {
    const pm = parseTopLevelPdfDict(objStmParms.dictInner);
    const pred = parseDirectNonNegInt(pm.get('/Predictor')) ?? 1;
    if (pred !== 1) {
      ctx.budgetExceeded = true;
      return null;
    }
  } else if (objStmParms.kind === 'unsupported') {
    ctx.budgetExceeded = true;
    return null;
  }

  if (firstOffset > decodedBytes.byteLength) {
    ctx.objStmCache.set(stmObjNum, null);
    return null;
  }

  const headerStr = decodeLatin1(decodedBytes.subarray(0, firstOffset)).trim();
  const rawTokens = headerStr ? headerStr.split(/\s+/) : [];
  if (rawTokens.length !== nCount * 2) {
    ctx.objStmCache.set(stmObjNum, null);
    return null;
  }
  const offsets: Array<{ id: number; relOffset: number }> = [];
  let prevRel = -1;
  const maxRel = decodedBytes.byteLength - firstOffset;
  for (let i = 0; i < nCount; i++) {
    const idTok = rawTokens[i * 2];
    const offTok = rawTokens[i * 2 + 1];
    if (!/^\d+$/.test(idTok) || !/^\d+$/.test(offTok)) {
      ctx.objStmCache.set(stmObjNum, null);
      return null;
    }
    const id = Number(idTok);
    const relOffset = Number(offTok);
    if (!Number.isSafeInteger(id) || id <= 0 || !Number.isSafeInteger(relOffset) || relOffset < prevRel || relOffset >= maxRel) {
      ctx.objStmCache.set(stmObjNum, null);
      return null;
    }
    prevRel = relOffset;
    offsets.push({ id, relOffset });
  }

  const decoded: DecodedObjStm = { firstOffset, offsets, bytes: decodedBytes };
  ctx.objStmCache.set(stmObjNum, decoded);
  return decoded;
}

async function resolveIndirectObjectBody(
  ctx: ValidationContext,
  entries: Map<number, XrefEntry>,
  ref: IndirectRef
): Promise<{ body: string; truncated: boolean; requiresEndObj: boolean } | null> {
  if (ctx.resolveDepth >= 16) {
    ctx.budgetExceeded = true;
    return null;
  }
  ctx.resolveDepth++;
  try {
    return await resolveIndirectObjectBodyInner(ctx, entries, ref);
  } finally {
    ctx.resolveDepth--;
  }
}

async function resolveIndirectObjectBodyInner(
  ctx: ValidationContext,
  entries: Map<number, XrefEntry>,
  ref: IndirectRef
): Promise<{ body: string; truncated: boolean; requiresEndObj: boolean } | null> {
  const entry = entries.get(ref.objNum);
  // Free tombstone (`type === 0`) or missing entry -> object does NOT exist!
  if (!entry || entry.type === 0) return null;

  let objBody: string | null = null;
  let objBodyTruncated = false;
  let requiresEndObj = false;

  if (entry.type === 1) {
    if (entry.field3 !== ref.genNum) return null;
    if (entry.field2 < 0 || entry.field2 >= ctx.sizeBytes) return null;
    const chunk = await boundedRead(ctx, entry.field2, Math.min(MAX_OBJ_CHUNK, ctx.sizeBytes - entry.field2));
    if (!chunk) return null;
    objBodyTruncated = entry.field2 + chunk.byteLength < ctx.sizeBytes;
    const text = decodeLatin1(chunk);
    const hdrMatch = text.match(/^\s*(\d+)\s+(\d+)\s+obj\b/);
    if (!hdrMatch) {
      if (objBodyTruncated && /^\s*(?:\d+(?:\s+\d+(?:\s+o(?:b)?)?)?)?$/.test(text)) {
        ctx.budgetExceeded = true;
      }
      return null;
    }
    if (Number(hdrMatch[1]) !== ref.objNum || Number(hdrMatch[2]) !== ref.genNum) return null;
    objBody = text.slice(hdrMatch[0].length);
    requiresEndObj = true;
  } else {
    // Type 2: compressed object in ObjStm — MUST have generation 0 AND match exact recorded slot index `entry.field3`!
    if (ref.genNum !== 0) return null;
    const stm = await getDecodedObjStm(ctx, entries, entry.field2);
    if (!stm) return null;
    const slotIdx = entry.field3;
    if (slotIdx < 0 || slotIdx >= stm.offsets.length) return null;
    if (stm.offsets[slotIdx].id !== ref.objNum) return null;
    const start = stm.firstOffset + stm.offsets[slotIdx].relOffset;
    const end =
      slotIdx + 1 < stm.offsets.length
        ? stm.firstOffset + stm.offsets[slotIdx + 1].relOffset
        : stm.bytes.byteLength;
    if (start < stm.firstOffset || start >= end || end > stm.bytes.byteLength) return null;
    objBodyTruncated = end - start > MAX_OBJ_CHUNK;
    objBody = decodeLatin1(stm.bytes.subarray(start, Math.min(end, start + MAX_OBJ_CHUNK)));
  }

  return objBody ? { body: objBody, truncated: objBodyTruncated, requiresEndObj } : null;
}

function verifyIndirectObjectEnd(
  ctx: ValidationContext,
  resolved: { body: string; truncated: boolean; requiresEndObj: boolean },
  afterValIdx: number
): boolean {
  const pos = skipWsAndComments(resolved.body, afterValIdx);
  if (!resolved.requiresEndObj) {
    // Compressed object inside ObjStm: if the slot was truncated at MAX_OBJ_CHUNK, we cannot verify its full boundary!
    if (resolved.truncated) {
      ctx.budgetExceeded = true;
      return false;
    }
    if (pos < resolved.body.length) return false;
    return true;
  }
  if (pos + 6 > resolved.body.length) {
    if (resolved.truncated) ctx.budgetExceeded = true;
    return false;
  }
  if (!resolved.body.startsWith('endobj', pos)) return false;
  const afterKw = pos + 6;
  if (afterKw >= resolved.body.length) {
    if (resolved.truncated) {
      ctx.budgetExceeded = true;
      return false;
    }
    return true;
  }
  return isPdfWhitespace(resolved.body[afterKw]) || isPdfDelimiter(resolved.body[afterKw]);
}

async function resolveIndirectObjectDict(
  ctx: ValidationContext,
  entries: Map<number, XrefEntry>,
  ref: IndirectRef
): Promise<Map<string, string> | null> {
  const resolved = await resolveIndirectObjectBody(ctx, entries, ref);
  if (!resolved) return null;
  const trimmedStart = skipWsAndComments(resolved.body, 0);
  if (trimmedStart >= resolved.body.length || (trimmedStart === resolved.body.length - 1 && resolved.body[trimmedStart] === '<')) {
    if (resolved.truncated) ctx.budgetExceeded = true;
    return null;
  }
  if (resolved.body[trimmedStart] !== '<' || resolved.body[trimmedStart + 1] !== '<') return null;
  const dictObj = extractBalancedPdfDict(resolved.body, trimmedStart);
  if (!dictObj || dictObj.start !== trimmedStart) {
    if (resolved.truncated) ctx.budgetExceeded = true;
    return null;
  }
  if (!verifyIndirectObjectEnd(ctx, resolved, dictObj.end)) return null;
  return parseTopLevelPdfDict(dictObj.inner);
}

async function resolveDirectOrIndirectName(
  ctx: ValidationContext,
  entries: Map<number, XrefEntry>,
  rawVal: string | undefined
): Promise<string | null> {
  if (!rawVal) return null;
  if (rawVal.startsWith('/')) return decodePdfName(rawVal);
  const ref = parseIndirectRef(rawVal);
  if (!ref) return null;
  const resolved = await resolveIndirectObjectBody(ctx, entries, ref);
  if (!resolved) return null;
  const pos = skipWsAndComments(resolved.body, 0);
  if (pos >= resolved.body.length) {
    if (resolved.truncated) ctx.budgetExceeded = true;
    return null;
  }
  if (resolved.body[pos] !== '/') return null;
  const scanned = scanPdfValue(resolved.body, pos);
  if (!scanned) {
    if (resolved.truncated) ctx.budgetExceeded = true;
    return null;
  }
  if (!verifyIndirectObjectEnd(ctx, resolved, scanned.end)) return null;
  return decodePdfName(scanned.raw);
}

async function resolveDirectOrIndirectInt(
  ctx: ValidationContext,
  entries: Map<number, XrefEntry>,
  rawVal: string | undefined
): Promise<number | null> {
  const direct = parseDirectNonNegInt(rawVal);
  if (direct !== null) return direct;
  const ref = parseIndirectRef(rawVal);
  if (!ref) return null;
  const resolved = await resolveIndirectObjectBody(ctx, entries, ref);
  if (!resolved) return null;
  const pos = skipWsAndComments(resolved.body, 0);
  if (pos >= resolved.body.length) {
    if (resolved.truncated) ctx.budgetExceeded = true;
    return null;
  }
  const tok = scanPdfValue(resolved.body, pos);
  if (!tok) {
    if (resolved.truncated) ctx.budgetExceeded = true;
    return null;
  }
  if (!verifyIndirectObjectEnd(ctx, resolved, tok.end)) return null;
  return parseDirectNonNegInt(tok.raw.trim());
}

async function resolveDirectOrIndirectArray(
  ctx: ValidationContext,
  entries: Map<number, XrefEntry>,
  rawVal: string | undefined
): Promise<string | undefined> {
  if (!rawVal) return undefined;
  if (rawVal.startsWith('[')) return rawVal;
  const ref = parseIndirectRef(rawVal);
  if (!ref) return undefined;
  const resolved = await resolveIndirectObjectBody(ctx, entries, ref);
  if (!resolved) return undefined;
  const start = skipWsAndComments(resolved.body, 0);
  if (start >= resolved.body.length) {
    if (resolved.truncated) ctx.budgetExceeded = true;
    return undefined;
  }
  if (resolved.body[start] !== '[') return undefined;
  const tok = scanPdfValue(resolved.body, start);
  if (!tok) {
    if (resolved.truncated) ctx.budgetExceeded = true;
    return undefined;
  }
  if (!verifyIndirectObjectEnd(ctx, resolved, tok.end)) return undefined;
  return tok.raw;
}

/**
 * Full bounded DFS page-tree verification:
 * - Resolves EVERY child in `/Kids`, verifies `/Parent` matches this `/Pages` node (when present),
 * - Recursively sums `/Page` leaf counts and checks intermediate `/Pages` `/Count` consistency,
 * - Sets `ctx.budgetExceeded = true` (inconclusive) if tree exceeds MAX_TREE_NODES_TOTAL / MAX_PAGE_TREE_DEPTH / maxReads,
 * - Returns `-1` on any definitive structural corruption (unresolved kid, cycle, bad `/Type`, or `/Parent` mismatch).
 */
async function countVerifiedPages(
  ctx: ValidationContext,
  entries: Map<number, XrefEntry>,
  nodeRef: IndirectRef,
  pagesDict: Map<string, string>,
  visited: Set<string>,
  depth = 0
): Promise<number> {
  if (depth > MAX_PAGE_TREE_DEPTH) {
    ctx.budgetExceeded = true;
    return -1;
  }
  const kidsArrayStr = await resolveDirectOrIndirectArray(ctx, entries, pagesDict.get('/Kids'));
  if (ctx.budgetExceeded) return -1;
  const { refs: kidsRefs, truncated: kidsArrayTruncated, invalid: kidsArrayInvalid } = parseIndirectRefArray(
    kidsArrayStr,
    ctx.maxTreeNodes
  );
  if (kidsArrayInvalid) {
    // Missing or malformed /Kids array on a /Pages node -> definitive corruption!
    return -1;
  }
  if (kidsArrayTruncated) {
    ctx.budgetExceeded = true;
    return -1;
  }
  if (kidsRefs.length === 0) return 0;

  let leafTotal = 0;
  for (const kidRef of kidsRefs) {
    if (ctx.nodes >= ctx.maxTreeNodes) {
      ctx.budgetExceeded = true;
      return -1;
    }
    const key = `${kidRef.objNum}:${kidRef.genNum}`;
    if (visited.has(key)) {
      return -1;
    }
    visited.add(key);
    ctx.nodes++;

    const kidDict = await resolveIndirectObjectDict(ctx, entries, kidRef);
    if (ctx.budgetExceeded) return -1;
    if (!kidDict) return -1;

    // PDF 32000-1 §7.7.3: /Parent is REQUIRED on every non-root /Pages and /Page node and MUST match its parent!
    const parentRef = parseIndirectRef(kidDict.get('/Parent'));
    if (!parentRef || parentRef.objNum !== nodeRef.objNum || parentRef.genNum !== nodeRef.genNum) {
      return -1;
    }

    const kidType = await resolveDirectOrIndirectName(ctx, entries, kidDict.get('/Type'));
    if (ctx.budgetExceeded) return -1;
    if (kidType === '/Page') {
      leafTotal += 1;
    } else if (kidType === '/Pages') {
      const subCount = await countVerifiedPages(ctx, entries, kidRef, kidDict, visited, depth + 1);
      if (ctx.budgetExceeded) return -1;
      if (subCount < 0) return -1;
      const declaredSub = await resolveDirectOrIndirectInt(ctx, entries, kidDict.get('/Count'));
      if (ctx.budgetExceeded) return -1;
      if (declaredSub === null || declaredSub !== subCount) return -1;
      leafTotal += subCount;
    } else {
      return -1;
    }
  }
  return leafTotal;
}

export async function validatePdfBounded(
  readRange: BoundedRangeReader,
  sizeBytes: number,
  options?: PdfValidationOptions
): Promise<PdfValidationResult> {
  if (!Number.isFinite(sizeBytes) || sizeBytes < 64) {
    return { valid: false, sizeBytes: Math.max(0, sizeBytes), pageCount: 0, headerMagic: '', error: 'PDF file too small' };
  }

  // Default isolate admission control ON for all Worker paths; offline Node scripts explicitly pass `isolatePooled: false`!
  const pooled = options?.isolatePooled !== false;
  if (pooled) {
    if (activeIsolateValidations >= MAX_ISOLATE_CONCURRENT_VALIDATIONS) {
      return {
        valid: false,
        inconclusive: true,
        retryable: true,
        sizeBytes,
        pageCount: 0,
        headerMagic: '',
        error: 'Validation memory pool temporarily saturated; please retry shortly',
      };
    }
    activeIsolateValidations++;
  }

  try {
    return await validatePdfBoundedInner(readRange, sizeBytes, options);
  } finally {
    if (pooled) {
      activeIsolateValidations = Math.max(0, activeIsolateValidations - 1);
    }
  }
}

async function validatePdfBoundedInner(
  readRange: BoundedRangeReader,
  sizeBytes: number,
  options?: PdfValidationOptions
): Promise<PdfValidationResult> {
  const ctx: ValidationContext = {
    readRange,
    sizeBytes,
    maxReads: options?.maxReads ?? MAX_READS_TOTAL,
    maxTreeNodes: options?.maxTreeNodes ?? MAX_TREE_NODES_TOTAL,
    maxXrefRows: options?.maxXrefRows ?? MAX_XREF_ROWS_TOTAL,
    maxInflateTotal: options?.maxInflateTotal ?? MAX_INFLATE_TOTAL,
    maxStreamInflateBytes: options?.maxStreamInflateBytes ?? MAX_INFLATE_PER_STREAM,
    reads: 0,
    nodes: 0,
    inflatedBytes: 0,
    totalXrefRows: 0,
    budgetExceeded: false,
    isEncrypted: false,
    resolveDepth: 0,
    decodingObjStms: new Set(),
    objStmCache: new Map(),
    readCache: [],
  };

  const headLen = Math.min(1024, sizeBytes);
  const tailLen = Math.min(8192, sizeBytes);
  const [headBytes, tailBytes] = await Promise.all([
    boundedRead(ctx, 0, headLen),
    sizeBytes > headLen ? boundedRead(ctx, sizeBytes - tailLen, tailLen) : Promise.resolve(null),
  ]);
  if (!headBytes) {
    return { valid: false, inconclusive: true, sizeBytes, pageCount: 0, headerMagic: '', error: 'Unable to read PDF header' };
  }

  const headText = decodeLatin1(headBytes);
  const tailText = tailBytes ? decodeLatin1(tailBytes) : headText;
  const headerMagic = headText.slice(0, 8);

  if (!/^%PDF-[12]\.\d/.test(headerMagic)) {
    return {
      valid: false,
      sizeBytes,
      pageCount: 0,
      headerMagic,
      error: `Invalid PDF signature: expected %PDF-1.x or %PDF-2.x, got ${JSON.stringify(headerMagic)}`,
    };
  }

  const startXrefMatches = [...tailText.matchAll(/startxref\s+(\d+)\s+%%EOF/g)];
  if (startXrefMatches.length === 0) {
    return {
      valid: false,
      sizeBytes,
      pageCount: 0,
      headerMagic,
      error: 'Corrupt or truncated PDF (missing startxref / %%EOF trailer)',
    };
  }

  const lastMatch = startXrefMatches[startXrefMatches.length - 1];
  const afterFinalEof = tailText.slice((lastMatch.index ?? 0) + lastMatch[0].length);
  // Reject truncated incremental updates or non-whitespace/non-comment trailing junk after the final %%EOF!
  const cleanedTrailing = afterFinalEof.replace(/%[^\r\n]*/g, '').replace(/[\s\0]/g, '');
  if (cleanedTrailing.length > 0) {
    return {
      valid: false,
      sizeBytes,
      pageCount: 0,
      headerMagic,
      error: 'Corrupt or truncated PDF (unexpected trailing data after final %%EOF)',
    };
  }

  const initialXrefOffset = Number(lastMatch[1]);
  if (!Number.isInteger(initialXrefOffset) || initialXrefOffset < 8 || initialXrefOffset >= sizeBytes) {
    return {
      valid: false,
      sizeBytes,
      pageCount: 0,
      headerMagic,
      error: 'Invalid PDF startxref offset',
    };
  }

  const entries = new Map<number, XrefEntry>();
  let rootRef: IndirectRef | null = null;
  let nextOffset: number | null = initialXrefOffset;
  const visitedOffsets = new Set<number>();

  // Follow up to MAX_XREF_PREV_HOPS (32) incremental xref sections (/Prev), bounded by maxReads & visitedOffsets;
  // explicitly reject cyclic or out-of-range /Prev and /XRefStm offsets!
  for (let hop = 0; hop < MAX_XREF_PREV_HOPS && nextOffset !== null; hop++) {
    if (visitedOffsets.has(nextOffset) || nextOffset < 8 || nextOffset >= sizeBytes) {
      return {
        valid: false,
        sizeBytes,
        pageCount: 0,
        headerMagic,
        error: visitedOffsets.has(nextOffset)
          ? 'Corrupt PDF: cyclic /Prev cross-reference chain'
          : 'Corrupt PDF: out-of-range /Prev cross-reference offset',
      };
    }
    visitedOffsets.add(nextOffset);

    const chunkLen = Math.min(MAX_XREF_CHUNK, sizeBytes - nextOffset);
    const xrefBytes = await boundedRead(ctx, nextOffset, chunkLen);
    if (!xrefBytes) break;
    const xrefText = decodeLatin1(xrefBytes);
    const trimmed = xrefText.trimStart();

    if (trimmed.startsWith('xref')) {
      const revEntries = new Map<number, XrefEntry>();
      const parsed = await readAndParseClassicXrefSection(ctx, nextOffset, xrefText, revEntries);
      if (!parsed.ok) {
        return {
          valid: false,
          inconclusive: ctx.budgetExceeded,
          sizeBytes,
          pageCount: 0,
          headerMagic,
          error: ctx.budgetExceeded ? 'PDF XRef table exceeds validation safety budget' : 'Invalid PDF XRef table',
        };
      }
      if (rootRef === null && parsed.rootRef !== null) rootRef = parsed.rootRef;
      // Hybrid-reference PDFs (PDF 1.5+): supplemental `/XRefStm` takes precedence OVER classic table
      if (parsed.xrefStmOffset !== null) {
        if (parsed.xrefStmOffset < 8 || parsed.xrefStmOffset >= sizeBytes) {
          return {
            valid: false,
            sizeBytes,
            pageCount: 0,
            headerMagic,
            error: 'Corrupt PDF: out-of-range /XRefStm offset',
          };
        }
        const hybLen = Math.min(MAX_XREF_CHUNK, sizeBytes - parsed.xrefStmOffset);
        const hybBytes = await boundedRead(ctx, parsed.xrefStmOffset, hybLen);
        if (!hybBytes) break;
        const hybEntries = new Map<number, XrefEntry>();
        const hybParsed = await parseXrefStream(ctx, parsed.xrefStmOffset, hybBytes, hybEntries);
        if (!hybParsed.ok) {
          return {
            valid: false,
            inconclusive: ctx.budgetExceeded,
            sizeBytes,
            pageCount: 0,
            headerMagic,
            error: ctx.budgetExceeded ? 'PDF /XRefStm exceeds validation safety budget' : 'Invalid PDF /XRefStm',
          };
        }
        for (const [objNum, entry] of hybEntries.entries()) {
          revEntries.set(objNum, entry);
        }
      }
      for (const [objNum, entry] of revEntries.entries()) {
        if (!entries.has(objNum)) entries.set(objNum, entry);
      }
      nextOffset = parsed.prevOffset;
    } else if (/^\d+\s+\d+\s+obj\b/.test(trimmed)) {
      const revEntries = new Map<number, XrefEntry>();
      const parsed = await parseXrefStream(ctx, nextOffset, xrefBytes, revEntries);
      if (!parsed.ok) {
        return {
          valid: false,
          inconclusive: ctx.budgetExceeded,
          sizeBytes,
          pageCount: 0,
          headerMagic,
          error: ctx.budgetExceeded ? 'PDF XRef stream exceeds validation safety budget' : 'Invalid PDF XRef stream',
        };
      }
      for (const [objNum, entry] of revEntries.entries()) {
        if (!entries.has(objNum)) entries.set(objNum, entry);
      }
      if (rootRef === null && parsed.rootRef !== null) rootRef = parsed.rootRef;
      nextOffset = parsed.prevOffset;
    } else {
      return {
        valid: false,
        sizeBytes,
        pageCount: 0,
        headerMagic,
        error: 'Corrupt PDF: cross-reference offset does not point to valid xref table or stream',
      };
    }
  }
  if (nextOffset !== null && !ctx.budgetExceeded) {
    // Hit MAX_XREF_PREV_HOPS before reaching end of /Prev chain -> inconclusive!
    ctx.budgetExceeded = true;
  }
  const hasUnreadPrevSections = nextOffset !== null;

  if (ctx.budgetExceeded) {
    return {
      valid: false,
      inconclusive: true,
      sizeBytes,
      pageCount: 0,
      headerMagic,
      error: 'PDF exceeded bounded validation safety budget',
    };
  }

  if (!rootRef) {
    return {
      valid: false,
      inconclusive: hasUnreadPrevSections || undefined,
      sizeBytes,
      pageCount: 0,
      headerMagic,
      error: 'PDF trailer missing valid cross-reference /Root catalog reference',
    };
  }

  const catalogDict = await resolveIndirectObjectDict(ctx, entries, rootRef);
  if (ctx.budgetExceeded) {
    return { valid: false, inconclusive: true, sizeBytes, pageCount: 0, headerMagic, error: 'PDF exceeded validation safety budget' };
  }
  const catalogType = catalogDict ? await resolveDirectOrIndirectName(ctx, entries, catalogDict.get('/Type')) : null;
  if (ctx.budgetExceeded) {
    return { valid: false, inconclusive: true, sizeBytes, pageCount: 0, headerMagic, error: 'PDF exceeded validation safety budget' };
  }
  if (!catalogDict || catalogType !== '/Catalog') {
    return {
      valid: false,
      inconclusive: hasUnreadPrevSections || undefined,
      sizeBytes,
      pageCount: 0,
      headerMagic,
      error: 'Unable to resolve readable PDF document /Catalog',
    };
  }

  const pagesRef = parseIndirectRef(catalogDict.get('/Pages'));
  if (!pagesRef) {
    return {
      valid: false,
      sizeBytes,
      pageCount: 0,
      headerMagic,
      error: 'PDF /Catalog is missing a valid /Pages indirect reference',
    };
  }

  const pagesDict = await resolveIndirectObjectDict(ctx, entries, pagesRef);
  if (ctx.budgetExceeded) {
    return { valid: false, inconclusive: true, sizeBytes, pageCount: 0, headerMagic, error: 'PDF exceeded validation safety budget' };
  }
  const pagesType = pagesDict ? await resolveDirectOrIndirectName(ctx, entries, pagesDict.get('/Type')) : null;
  if (ctx.budgetExceeded) {
    return { valid: false, inconclusive: true, sizeBytes, pageCount: 0, headerMagic, error: 'PDF exceeded validation safety budget' };
  }
  if (!pagesDict || pagesType !== '/Pages') {
    return {
      valid: false,
      inconclusive: hasUnreadPrevSections || undefined,
      sizeBytes,
      pageCount: 0,
      headerMagic,
      error: 'Unable to resolve readable PDF /Pages tree object',
    };
  }

  const pageCount = (await resolveDirectOrIndirectInt(ctx, entries, pagesDict.get('/Count'))) ?? 0;
  if (ctx.budgetExceeded) {
    return { valid: false, inconclusive: true, sizeBytes, pageCount: 0, headerMagic, error: 'PDF exceeded validation safety budget' };
  }
  if (pageCount < 1) {
    return {
      valid: false,
      inconclusive: hasUnreadPrevSections || undefined,
      sizeBytes,
      pageCount: 0,
      headerMagic,
      error: 'PDF page tree reports zero readable pages (/Count < 1)',
    };
  }

  const visited = new Set<string>([`${pagesRef.objNum}:${pagesRef.genNum}`]);
  const verifiedLeaves = await countVerifiedPages(ctx, entries, pagesRef, pagesDict, visited, 0);
  if (ctx.budgetExceeded) {
    return { valid: false, inconclusive: true, sizeBytes, pageCount: 0, headerMagic, error: 'PDF exceeded validation safety budget' };
  }
  if (verifiedLeaves < 1 || verifiedLeaves !== pageCount) {
    return {
      valid: false,
      inconclusive: hasUnreadPrevSections || undefined,
      sizeBytes,
      pageCount: 0,
      headerMagic,
      error:
        verifiedLeaves < 1
          ? 'PDF /Pages tree contains broken or unreadable /Page nodes'
          : `PDF /Pages /Count (${pageCount}) does not match verified page tree (${verifiedLeaves})`,
    };
  }

  return {
    valid: true,
    sizeBytes,
    pageCount: verifiedLeaves,
    headerMagic,
  };
}

export async function validatePdfBuffer(
  bytes: Uint8Array,
  options?: Pick<PdfValidationOptions, 'isolatePooled'>
): Promise<PdfValidationResult> {
  return validatePdfBounded(
    async (offset, length) => {
      const start = Math.max(0, Math.min(offset, bytes.byteLength));
      const end = Math.max(start, Math.min(start + length, bytes.byteLength));
      return bytes.subarray(start, end);
    },
    bytes.byteLength,
    {
      maxReads: 2048,
      maxTreeNodes: 16_384,
      maxXrefRows: 262_144,
      maxInflateTotal: 16_777_216,
      isolatePooled: options?.isolatePooled,
    }
  );
}
