import { escAttr } from '../lib/format';

export interface PagerOptions {
  total: number;
  start: number;
  size: number;
  hrefFor: (startOffset: number) => string;
  nextCursorHref?: string | null;
  extraClass?: string;
}

export function renderPager(opts: PagerOptions): string {
  const { total, start, size, hrefFor, nextCursorHref, extraClass } = opts;
  if (total <= 0) return '';

  const totalPages = Math.max(1, Math.ceil(total / size));
  const maxReachable = Math.floor(10_000 / size) + 1;
  const R = Math.min(totalPages, maxReachable);
  const current = Math.max(1, Math.min(R, Math.floor(start / size) + 1));

  if (totalPages <= 1 && !nextCursorHref) return '';

  const parts: string[] = [];

  if (current > 1) {
    parts.push(`<a href="${escAttr(hrefFor((current - 2) * size))}" rel="prev">&lsaquo; prev</a>`);
  } else {
    parts.push(`<span class="xb-off">&lsaquo; prev</span>`);
  }

  const pageNums = new Set<number>([1, R]);
  for (let p = Math.max(1, current - 2); p <= Math.min(R, current + 2); p++) {
    pageNums.add(p);
  }
  const sortedPages = Array.from(pageNums).sort((a, b) => a - b);

  let prevPage = 0;
  for (const p of sortedPages) {
    if (prevPage > 0 && p > prevPage + 1) {
      parts.push(`<span class="xb-off">&hellip;</span>`);
    }
    if (p === current) {
      parts.push(`<strong aria-current="page">${p}</strong>`);
    } else {
      parts.push(`<a href="${escAttr(hrefFor((p - 1) * size))}">${p}</a>`);
    }
    prevPage = p;
  }

  if (current < R) {
    parts.push(`<a href="${escAttr(hrefFor(current * size))}" rel="next">next &rsaquo;</a>`);
  } else if (nextCursorHref) {
    parts.push(`<a href="${escAttr(nextCursorHref)}" rel="next">next &rsaquo;</a>`);
  } else {
    parts.push(`<span class="xb-off">next &rsaquo;</span>`);
  }

  if (totalPages > R) {
    parts.push(`<span class="xb-note">first 10,000 shown</span>`);
  }

  const cls = extraClass ? `xb-pager ${extraClass}` : 'xb-pager';
  return `<nav class="${cls}" aria-label="Pages">${parts.join(' ')}</nav>`;
}
