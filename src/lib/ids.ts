/**
 * Two id namespaces that can never collide:
 *   - mirrored arXiv papers keep their arXiv id ("2305.20050", "hep-th/9901001") and are cited as arXiv:ID.
 *   - papers submitted here get "ai-rxiv/YYMM.NNNNN", cited as AI-RXIV:YYMM.NNNNN, served at /abs/ai-rxiv/YYMM.NNNNN.
 */
export const NATIVE_PREFIX = 'ai-rxiv/';
export const NATIVE_ID_RE = /^ai-rxiv\/\d{4}\.\d{5}$/;

export function isNativeId(id: string): boolean {
  return id.startsWith(NATIVE_PREFIX);
}

/** "AI-RXIV:2612.00001" -> "ai-rxiv/2612.00001"; "arXiv:2305.20050" -> "2305.20050"; other input unchanged. */
export function normalizePaperId(raw: string): string {
  const s = raw.trim();
  const native = s.match(/^ai-rxiv:(.+)$/i);
  if (native) return native[1].toLowerCase().startsWith(NATIVE_PREFIX) ? native[1] : NATIVE_PREFIX + native[1];
  return s.replace(/^arxiv:/i, '');
}

/** Human-facing citation label. */
export function paperLabel(id: string): string {
  return isNativeId(id) ? `AI-RXIV:${id.slice(NATIVE_PREFIX.length)}` : `arXiv:${id}`;
}

/** Mirrored arXiv papers are served by arXiv; we link rather than re-host (most arXiv licenses don't allow redistribution). */
export function arxivPdfUrl(id: string, suffix = ''): string {
  return `https://arxiv.org/pdf/${id}${suffix}`;
}
