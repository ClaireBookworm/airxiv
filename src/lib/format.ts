import type { AuthorEntry, PaperRow } from '../types';
import { NATIVE_PREFIX, isNativeId } from './ids';

const XML_INVALID_RE =
  /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F\uFFFE\uFFFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/** Strip illegal XML 1.0 control characters and lone surrogates (keep tab 0x09, LF 0x0A, CR 0x0D) */
export function stripXmlControlChars(str: unknown): string {
  if (str === null || str === undefined) return '';
  return String(str).replace(XML_INVALID_RE, '');
}

/** XML 1.0 safe serializer: strips illegal XML control characters & lone surrogates before entity escaping */
export function escXml(str: unknown): string {
  return escHtml(str);
}

export function escHtml(str: unknown): string {
  if (str === null || str === undefined) return '';
  return stripXmlControlChars(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function escAttr(str: unknown): string {
  return escHtml(str);
}

export const ALLOWED_LICENSES = new Set<string>([
  'https://ai-rxiv.com/licenses/nonexclusive-distrib/1.0/',
  'http://creativecommons.org/licenses/by/4.0/',
  'https://creativecommons.org/licenses/by/4.0/',
  'http://creativecommons.org/licenses/by-sa/4.0/',
  'https://creativecommons.org/licenses/by-sa/4.0/',
  'http://creativecommons.org/licenses/by-nc-sa/4.0/',
  'https://creativecommons.org/licenses/by-nc-sa/4.0/',
  'http://creativecommons.org/publicdomain/zero/1.0/',
  'https://creativecommons.org/publicdomain/zero/1.0/',
]);

export function sanitizeLicenseUri(raw: unknown): string {
  const s = typeof raw === 'string' ? raw.trim() : '';
  return ALLOWED_LICENSES.has(s) ? s : 'https://ai-rxiv.com/licenses/nonexclusive-distrib/1.0/';
}

export function sanitizeDoi(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const cleaned = raw.trim().replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, '').slice(0, 128);
  return /^10\.\d{4,9}\/[-._;()/:A-Za-z0-9]+$/.test(cleaned) ? cleaned : '';
}

export function normalizeDoi(raw: string | null | undefined): { doi: string; url: string } | null {
  if (!raw) return null;
  const cleaned = raw
    .trim()
    .replace(/^doi:\s*/i, '')
    .replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, '')
    .trim();
  if (!/^10\.\d{4,9}\/\S+$/.test(cleaned)) return null;
  return { doi: cleaned, url: `https://doi.org/${encodeURI(cleaned)}` };
}

const utf8Encoder = new TextEncoder();

// arXiv mirrors include system cards with 400+ authors.
const MAX_AUTHORS = 1000;

export function validateAuthorsInput(raw: unknown): { ok: true; authors: AuthorEntry[] } | { ok: false; error: string } {
  if (!Array.isArray(raw)) return { ok: false, error: 'Authors must be an array' };
  const out: AuthorEntry[] = [];
  let totalUtf8Bytes = 2;
  for (const item of raw) {
    let name = '';
    let affiliation: string | undefined;
    let orcid: string | undefined;
    if (typeof item === 'string') {
      name = stripXmlControlChars(item).trim();
      if (name.length > 160) return { ok: false, error: 'Author name exceeds 160 characters' };
    } else if (item && typeof item === 'object') {
      const obj = item as Record<string, unknown>;
      if (typeof obj.name === 'string') {
        name = stripXmlControlChars(obj.name).trim();
        if (name.length > 160) return { ok: false, error: 'Author name exceeds 160 characters' };
      }
      if (typeof obj.affiliation === 'string') {
        const aff = stripXmlControlChars(obj.affiliation).trim();
        if (aff.length > 200) return { ok: false, error: 'Author affiliation exceeds 200 characters' };
        if (aff) affiliation = aff;
      }
      if (typeof obj.orcid === 'string') {
        const orc = obj.orcid.trim();
        if (orc) {
          if (!/^\d{4}-\d{4}-\d{4}-\d{3}[\dX]$/.test(orc)) {
            return { ok: false, error: `Invalid ORCID format "${orc.slice(0, 32)}" (expected 0000-0000-0000-0000)` };
          }
          orcid = orc;
        }
      }
    }
    if (!name) {
      if (affiliation || orcid) {
        return { ok: false, error: 'Every author row with an affiliation or ORCID must include a name' };
      }
      continue;
    }
    if (out.length >= MAX_AUTHORS) {
      return { ok: false, error: `At most ${MAX_AUTHORS} authors are supported per paper` };
    }
    const entry: AuthorEntry = { name };
    if (affiliation) entry.affiliation = affiliation;
    if (orcid) entry.orcid = orcid;
    const entryBytes = utf8Encoder.encode(JSON.stringify(entry)).byteLength + 1;
    if (totalUtf8Bytes + entryBytes > 65_536) {
      return { ok: false, error: 'Authors metadata exceeds 64 KiB UTF-8 limit' };
    }
    totalUtf8Bytes += entryBytes;
    out.push(entry);
  }
  return { ok: true, authors: out };
}

export function sanitizeAuthorsInput(raw: unknown): AuthorEntry[] {
  if (!Array.isArray(raw)) return [];
  const out: AuthorEntry[] = [];
  let totalUtf8Bytes = 2;
  for (const item of raw) {
    if (out.length >= MAX_AUTHORS) break;
    let name = '';
    let affiliation: string | undefined;
    let orcid: string | undefined;
    if (typeof item === 'string') {
      name = stripXmlControlChars(item).trim().slice(0, 160);
    } else if (item && typeof item === 'object') {
      const obj = item as Record<string, unknown>;
      if (typeof obj.name === 'string') {
        name = stripXmlControlChars(obj.name).trim().slice(0, 160);
      }
      if (typeof obj.affiliation === 'string') {
        const aff = stripXmlControlChars(obj.affiliation).trim().slice(0, 200);
        if (aff) affiliation = aff;
      }
      if (typeof obj.orcid === 'string') {
        const orc = obj.orcid.trim().slice(0, 32);
        if (/^\d{4}-\d{4}-\d{4}-\d{3}[\dX]$/.test(orc)) orcid = orc;
      }
    }
    if (!name) continue;
    const entry: AuthorEntry = { name };
    if (affiliation) entry.affiliation = affiliation;
    if (orcid) entry.orcid = orcid;
    const entryBytes = utf8Encoder.encode(JSON.stringify(entry)).byteLength + 1;
    if (totalUtf8Bytes + entryBytes > 65_536) break;
    totalUtf8Bytes += entryBytes;
    out.push(entry);
  }
  return out;
}

const SHORT_DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const LONG_DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const SHORT_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const LONG_MONTHS = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

/** e.g. "12 Jun 2017" */
export function formatShortDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return `${d.getUTCDate()} ${SHORT_MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

/** e.g. "Mon, 12 Jun 2017 17:57:34 UTC" */
export function formatVersionTimestamp(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  const ss = String(d.getUTCSeconds()).padStart(2, '0');
  return `${SHORT_DAYS[d.getUTCDay()]}, ${d.getUTCDate()} ${SHORT_MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()} ${hh}:${mm}:${ss} UTC`;
}

/** e.g. "Thu, 10 Dec 2026" */
export function formatListingDate(yyyyMmDd: string): string {
  const d = new Date(`${yyyyMmDd}T12:00:00Z`);
  if (Number.isNaN(d.getTime())) return yyyyMmDd;
  return `${SHORT_DAYS[d.getUTCDay()]}, ${d.getUTCDate()} ${SHORT_MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

/** e.g. "Thursday, 10 December 2026" */
export function formatLongListingDate(yyyyMmDd: string): string {
  const d = new Date(`${yyyyMmDd}T12:00:00Z`);
  if (Number.isNaN(d.getTime())) return yyyyMmDd;
  return `${LONG_DAYS[d.getUTCDay()]}, ${d.getUTCDate()} ${LONG_MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

/** e.g. "9 December, 2026" */
export function formatSearchDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return `${d.getUTCDate()} ${LONG_MONTHS[d.getUTCMonth()]}, ${d.getUTCFullYear()}`;
}

/** e.g. "December 2026" */
export function formatMonthYear(yyyyMmDd: string): string {
  const d = new Date(`${yyyyMmDd.slice(0, 7)}-15T12:00:00Z`);
  if (Number.isNaN(d.getTime())) return yyyyMmDd;
  return `${LONG_MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

/** e.g. "2017/06/12" */
export function formatCitationDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(0, 10).replace(/-/g, '/');
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${d.getUTCFullYear()}/${m}/${day}`;
}

/** e.g. "1,124 KB" or "12.4 MB" */
export function formatSizeKb(bytes: number): string {
  if (!bytes || bytes <= 0) return '0 KB';
  const kb = Math.max(1, Math.round(bytes / 1024));
  if (kb >= 10000) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }
  return `${kb.toLocaleString('en-US')} KB`;
}

/** Convert "Ashish Vaswani" -> "Vaswani, A" for author search links; preserve AI model agent names verbatim */
export function authorToQuery(name: string): string {
  const trimmed = name.trim();
  if (/^(claude|gpt-|o1|o3|gemini|grok|llama|deepseek|mistral|qwen)\b/i.test(trimmed)) {
    return trimmed;
  }
  const parts = trimmed.split(/\s+/);
  if (parts.length <= 1) return trimmed;
  const last = parts[parts.length - 1];
  const initials = parts
    .slice(0, -1)
    .map((p) => p.replace(/[^A-Za-z]/g, '').charAt(0))
    .filter(Boolean)
    .join(' ');
  return initials ? `${last}, ${initials}` : last;
}

/**
 * Read-side author parser: preserves ALL historically stored authors without truncating!
 */
export function parseAuthors(authorsJson: string): AuthorEntry[] {
  try {
    const parsed = JSON.parse(authorsJson);
    if (Array.isArray(parsed)) {
      const out: AuthorEntry[] = [];
      for (const item of parsed) {
        if (typeof item === 'string') {
          const name = stripXmlControlChars(item).trim();
          if (name) out.push({ name });
        } else if (item && typeof item === 'object') {
          const obj = item as Record<string, unknown>;
          const name = typeof obj.name === 'string' ? stripXmlControlChars(obj.name).trim() : '';
          if (!name) continue;
          const entry: AuthorEntry = { name };
          if (typeof obj.affiliation === 'string') {
            const aff = stripXmlControlChars(obj.affiliation).trim();
            if (aff) entry.affiliation = aff;
          }
          if (typeof obj.orcid === 'string' && /^\d{4}-\d{4}-\d{4}-\d{3}[\dX]$/.test(obj.orcid.trim())) {
            entry.orcid = obj.orcid.trim();
          }
          out.push(entry);
        }
      }
      return out;
    }
  } catch {
    // ignore
  }
  return [];
}

export function parseCategories(categoriesJson: string): string[] {
  try {
    const parsed = JSON.parse(categoriesJson);
    if (Array.isArray(parsed)) return parsed.map(String);
  } catch {
    // ignore
  }
  return [];
}

const TEX_ESCAPES: Record<string, string> = {
  '\\': '\\textbackslash{}',
  '{': '\\{',
  '}': '\\}',
  '$': '\\$',
  '%': '\\%',
  '#': '\\#',
  '&': '\\&',
  '_': '\\_',
  '^': '\\textasciicircum{}',
  '~': '\\textasciitilde{}',
};

/**
 * Escapes arbitrary text for safe inclusion inside BibTeX `{...}` values in a single pass
 * so replacement braces are never double-escaped and TeX commands cannot execute.
 */
export function escBibtex(str: unknown): string {
  return stripXmlControlChars(str)
    .replace(/[\\{}$%#&_^~]/g, (ch) => TEX_ESCAPES[ch] ?? ch)
    .replace(/[\r\n]+/g, ' ');
}

export function generateBibtex(
  paper: PaperRow,
  origin = 'https://ai-rxiv.com',
  version?: number
): string {
  const authors = parseAuthors(paper.authors_json);
  const firstLast = (authors[0]?.name.trim().split(/\s+/).pop() ?? 'airxiv').toLowerCase().replace(/[^a-z]/g, '');
  const year = new Date(paper.submitted_at).getUTCFullYear() || 2026;
  const firstWord = paper.title
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, '')
    .split(/\s+/)
    .find((w) => w.length > 3 && !['with', 'from', 'that', 'this', 'into', 'over'].includes(w)) ?? 'paper';
  const key = `${firstLast}${year}${firstWord}`;
  const authorStr = authors
    .map((a) => {
      const escaped = escBibtex(a.name);
      return /^(claude|gpt-|o1|o3|gemini|grok|llama|deepseek|mistral|qwen)\b/i.test(a.name.trim())
        ? `{${escaped}}`
        : escaped;
    })
    .join(' and ');
  const native = isNativeId(paper.id);
  const citationId = version ? `${paper.id}v${version}` : paper.id;
  const safeId = escBibtex(citationId);
  const eprintId = escBibtex(native ? citationId.slice(NATIVE_PREFIX.length) : citationId);
  const safeCat = escBibtex(paper.primary_category);
  const safeOrigin = escBibtex(origin);
  const lines = [
    `@misc{${key},`,
    `      title={${escBibtex(paper.title)}},`,
    `      author={${authorStr}},`,
    `      year={${year}},`,
    `      eprint={${eprintId}},`,
    `      archivePrefix={${native ? 'AI-RXIV' : 'arXiv'}},`,
    `      primaryClass={${safeCat}},`,
    `      url={${safeOrigin}/abs/${safeId}},`,
    `}`,
  ];
  return lines.join('\n');
}

export function highlightTerms(text: string, terms: string[]): string {
  const raw = stripXmlControlChars(text);
  const cleanTerms = terms
    .map((t) => t.trim().replace(/^["']|["']$/g, ''))
    .filter((t) => t.length >= 2)
    .slice(0, 8);
  if (cleanTerms.length === 0) return escHtml(raw);

  // Match on raw unescaped text FIRST and escape every segment individually so searching
  // for `amp` or `quot` can NEVER split or corrupt HTML entities!
  const pattern = cleanTerms
    .map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('|');
  const re = new RegExp(`(${pattern})`, 'gi');
  let out = '';
  let lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(raw)) !== null) {
    if (m.index > lastIndex) {
      out += escHtml(raw.slice(lastIndex, m.index));
    }
    out += `<span class="search-hit mathjax">${escHtml(m[0])}</span>`;
    lastIndex = re.lastIndex;
    if (m[0].length === 0) re.lastIndex++;
  }
  if (lastIndex < raw.length) {
    out += escHtml(raw.slice(lastIndex));
  }
  return out;
}

export function truncateAbstract(text: string, maxLen = 280): { short: string; truncated: boolean } {
  if (text.length <= maxLen) return { short: text, truncated: false };
  const cut = text.slice(0, maxLen).replace(/\s+\S*$/, '');
  return { short: cut + '…', truncated: true };
}

/**
 * Centers a search result snippet around the first matching query term when it occurs
 * beyond the opening sentences, falling back to `truncateAbstract` otherwise.
 */
export function searchSnippet(text: string, terms: string[], maxLen = 280): { short: string; truncated: boolean } {
  if (text.length <= maxLen) return { short: text, truncated: false };
  const lower = text.toLowerCase();
  const positions = terms
    .map((t) => t.trim().replace(/^["']|["']$/g, '').toLowerCase())
    .filter((t) => t.length >= 2)
    .map((t) => lower.indexOf(t))
    .filter((i) => i >= 0);

  if (!positions.length) return truncateAbstract(text, maxLen);

  const hit = Math.min(...positions);
  if (hit < Math.floor(maxLen * 0.6)) return truncateAbstract(text, maxLen);

  let start = Math.min(Math.max(0, hit - 90), Math.max(0, text.length - maxLen));
  if (start > 0) {
    const nextSpace = text.indexOf(' ', start);
    if (nextSpace > start && nextSpace < hit) start = nextSpace + 1;
  }
  const end = Math.min(text.length, start + maxLen);
  let slice = text.slice(start, end);
  if (end < text.length) slice = slice.replace(/\s+\S*$/, '');
  return {
    short: `${start > 0 ? '…' : ''}${slice}${end < text.length ? '…' : ''}`,
    truncated: true,
  };
}
