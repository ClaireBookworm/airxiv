import { modelDisclosure } from '../lib/models';
import type { PaperRow, SessionData } from '../types';
import type { PopulatedCategoryCounts, SubjectListingResult } from '../db/papers';
import { fileAccess } from '../lib/access';
import {
  escAttr,
  escHtml,
  formatListingDate,
  formatShortDate,
  parseAuthors,
  parseCategories,
  stripXmlControlChars,
} from '../lib/format';
import { resolveSource } from '../lib/provenance';
import {
  ARCHIVE_MAP,
  ARXIV_GROUPS,
  CATEGORY_MAP,
  getArchiveForCategory,
  getCategoryName,
  GROUP_MAP,
} from '../lib/taxonomy';
import { renderPage } from './layout';
import { renderPager } from './pager';

const SHORT_DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const SHORT_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function formatShortDayChip(yyyyMmDd: string): string {
  const d = new Date(`${yyyyMmDd}T12:00:00Z`);
  if (Number.isNaN(d.getTime())) return yyyyMmDd;
  return `${SHORT_DAYS[d.getUTCDay()]} ${d.getUTCDate()}`;
}

function formatShortMonthYear(yyyyMm: string): string {
  const d = new Date(`${yyyyMm}-15T12:00:00Z`);
  if (Number.isNaN(d.getTime())) return yyyyMm;
  return `${SHORT_MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

export function defaultCatchupDateUtc(): string {
  return new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

export function getArchiveDisplayName(archiveId: string): string {
  const arch = ARCHIVE_MAP.get(archiveId);
  if (!arch) return archiveId;
  return arch.id === 'cs' ? arch.groupName : arch.name;
}

function cleanHighlightTerms(terms: string[]): string[] {
  return terms
    .map((t) => t.trim().replace(/^["']|["']$/g, ''))
    .filter((t) => t.length >= 2)
    .slice(0, 8);
}

export function highlightWithMark(text: string, terms: string[]): string {
  const raw = stripXmlControlChars(text);
  const clean = cleanHighlightTerms(terms);
  if (clean.length === 0) return escHtml(raw);

  const pattern = clean.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  const re = new RegExp(`(${pattern})`, 'gi');
  let out = '';
  let lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(raw)) !== null) {
    if (m.index > lastIndex) {
      out += escHtml(raw.slice(lastIndex, m.index));
    }
    out += `<mark>${escHtml(m[0])}</mark>`;
    lastIndex = re.lastIndex;
    if (m[0].length === 0) re.lastIndex++;
  }
  if (lastIndex < raw.length) {
    out += escHtml(raw.slice(lastIndex));
  }
  return out;
}

export function buildHighlightedSnippet(abstract: string, terms: string[]): string {
  const raw = stripXmlControlChars(abstract).replace(/\s+/g, ' ').trim();
  if (!raw) return '';

  const clean = cleanHighlightTerms(terms);
  let start = 0;
  let end = Math.min(raw.length, 220);

  if (clean.length > 0) {
    const pattern = clean.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
    const re = new RegExp(pattern, 'i');
    const hit = re.exec(raw);
    if (hit) {
      const hitStart = hit.index;
      const hitEnd = hitStart + hit[0].length;
      start = Math.max(0, hitStart - 110);
      end = Math.min(raw.length, hitEnd + 110);

      if (start > 0) {
        const spaceIdx = raw.indexOf(' ', start);
        if (spaceIdx > 0 && spaceIdx < hitStart) {
          start = spaceIdx + 1;
        }
      }
      if (end < raw.length) {
        const spaceIdx = raw.lastIndexOf(' ', end);
        if (spaceIdx > hitEnd) {
          end = spaceIdx;
        }
      }
    } else if (raw.length > 220) {
      const spaceIdx = raw.lastIndexOf(' ', 220);
      if (spaceIdx > 120) end = spaceIdx;
    }
  } else if (raw.length > 220) {
    const spaceIdx = raw.lastIndexOf(' ', 220);
    if (spaceIdx > 120) end = spaceIdx;
  }

  const slice = raw.slice(start, end).trim();
  const prefix = start > 0 ? '&hellip;' : '';
  const suffix = end < raw.length ? '&hellip;' : '';
  return `${prefix}${highlightWithMark(slice, clean)}${suffix}`;
}

export interface RowRenderContext {
  mode: 'list' | 'search';
  rank?: number;
  pageSubject?: string;
  showAbstract: boolean;
  highlightTerms?: string[];
}

export function renderRow(
  paper: PaperRow & { listing_type?: string },
  ctx: RowRenderContext
): string {
  const authors = parseAuthors(paper.authors_json);
  const categories = parseCategories(paper.categories_json);
  const primary = paper.primary_category || categories[0] || '';
  const otherCats = categories.filter((c) => c !== primary).slice(0, 2);

  const visibleAuthors = authors.slice(0, 3);
  const overflowCount = Math.max(0, authors.length - 3);
  const fullAuthorsTitle = authors.map((a) => a.name).join(', ');

  const authorsHtml =
    visibleAuthors
      .map((a) => {
        const q = encodeURIComponent(`"${a.name}"`).replace(/%20/g, '+');
        return `<a href="/search/?searchtype=author&amp;query=${q}">${escHtml(a.name)}</a>`;
      })
      .join(', ') +
    (overflowCount > 0 ? ` <span title="${escAttr(fullAuthorsTitle)}">+${overflowCount}</span>` : '');

  const idCell =
    ctx.mode === 'search' && ctx.rank !== undefined
      ? `<span class="xr-rank">${ctx.rank}.</span> <a href="/abs/${escAttr(paper.id)}">${escHtml(paper.id)}</a>`
      : `<a href="/abs/${escAttr(paper.id)}">${escHtml(paper.id)}</a>`;

  const titleHtml =
    ctx.mode === 'search'
      ? highlightWithMark(paper.title, ctx.highlightTerms ?? [])
      : escHtml(paper.title);

  const metadata: string[] = [];
  if (ctx.mode === 'search') {
    metadata.push(`Submitted ${escHtml(formatShortDate(paper.submitted_at))}`);
    const src = resolveSource(paper.journal_ref, paper.comments);
    if (src) metadata.push(`Source: ${escHtml(src.name)}`);
  }
  const models = modelDisclosure(paper.ai_models_json);
  const modelHtml = models ? `<span class="xr-models">${models.label}: ${models.linksHtml}</span>` : '';
  const provenance = metadata.length || models
    ? `<div class="xr-prov">${metadata.join(' &middot; ')}${modelHtml}</div>`
    : '';

  let extraMain = '';
  if (ctx.mode === 'search') {
    const snipHtml = ctx.showAbstract
      ? `<p class="xr-snip">${buildHighlightedSnippet(paper.abstract, ctx.highlightTerms ?? [])}</p>`
      : '';
    extraMain = `${snipHtml}<details class="xr-abs"><summary>full abstract</summary><p>${highlightWithMark(paper.abstract, ctx.highlightTerms ?? [])}</p></details>`;
  } else {
    extraMain = `<details class="xr-abs"${ctx.showAbstract ? ' open' : ''}><summary>abstract</summary><p>${escHtml(paper.abstract)}</p></details>`;
  }

  let subjNotes = '';
  if (ctx.mode === 'list') {
    const pageSubj = ctx.pageSubject ?? '';
    const isArchivePage = ARCHIVE_MAP.has(pageSubj) && !CATEGORY_MAP.has(pageSubj);
    const isGroupPage = pageSubj.startsWith('grp_');
    const primaryInScope =
      !pageSubj ||
      isGroupPage ||
      primary === pageSubj ||
      (isArchivePage && getArchiveForCategory(primary) === pageSubj);
    const isCross = paper.listing_type === 'cross' || !primaryInScope;
    const isReplace = paper.listing_type === 'replace';
    if (isCross) subjNotes += `<span class="xr-x">cross-list</span>`;
    if (isReplace) subjNotes += `<span class="xr-x">replaced</span>`;
  }

  const subjCell = `<b>${escHtml(primary)}</b>${
    otherCats.length > 0 ? ` ${otherCats.map((c) => escHtml(c)).join(' ')}` : ''
  }${subjNotes}`;

  let filesCell: string;
  if (paper.status === 'withdrawn') {
    filesCell = `<span class="xr-wd">withdrawn</span>`;
  } else {
    const access = fileAccess(paper);
    const links: string[] = [];
    if (access.pdf) {
      links.push(`<a href="${escAttr(access.pdf)}">pdf</a>`);
    }
    links.push(`<a href="/bibtex/${escAttr(paper.id)}">bib</a>`);
    filesCell = links.join(' &middot; ');
  }

  const rowIdAttr = ctx.mode === 'list' ? ` id="p-${escAttr(paper.id)}"` : '';
  const withdrawnPrefix = paper.status === 'withdrawn' ? '<span class="xr-wd">Withdrawn &middot; </span>' : '';
  return `      <tr${rowIdAttr}>
        <td class="xr-id">${idCell}</td>
        <td class="xr-main">
          <a class="xr-title" href="/abs/${escAttr(paper.id)}">${withdrawnPrefix}${titleHtml}</a>
          ${authorsHtml ? `<div class="xr-auth">${authorsHtml}</div>` : ''}
          ${provenance}
          ${extraMain}
        </td>
        <td class="xr-subj">${subjCell}</td>
        <td class="xr-files">${filesCell}</td>
      </tr>`;
}

export interface ListPageOptions {
  canonical?: string;
  origin?: string;
  abstracts: 'show' | 'hide';
  byCategory?: Map<string, number>;
  hasContact?: boolean;
}

export function renderListPage(
  result: SubjectListingResult,
  session: SessionData | null,
  opts: ListPageOptions
): string {
  const { subject, mode, dateFilter, total, skip, show, papers, dates, latestDate } = result;
  const isNew = mode === 'new';
  const isCatchup = mode === 'catchup' && Boolean(dateFilter);
  const defaultAbstracts: 'show' | 'hide' = isNew ? 'show' : 'hide';
  const abstracts = opts.abstracts;

  const isGroup = subject.startsWith('grp_');
  const catInfo = CATEGORY_MAP.get(subject);
  const archiveId = isGroup
    ? ''
    : ARCHIVE_MAP.has(subject)
    ? subject
    : getArchiveForCategory(subject);
  const archInfo = archiveId ? ARCHIVE_MAP.get(archiveId) : undefined;
  const isCategoryChild = Boolean(catInfo && archInfo && catInfo.id !== archInfo.id);

  const archDisplayName = archInfo ? getArchiveDisplayName(archInfo.id) : subject;
  const displayName = isGroup
    ? GROUP_MAP.get(subject)?.name ?? subject
    : isCategoryChild
    ? catInfo!.name
    : archInfo
    ? archDisplayName
    : getCategoryName(subject);

  const headingHtml = isCategoryChild
    ? `<a href="/list/${escAttr(archInfo!.id)}/recent">${escHtml(archDisplayName)}</a> &rsaquo; ${escHtml(catInfo!.name)}`
    : escHtml(displayName);

  // Sibling strip for multi-category archives (flat archives render no strip)
  let siblingStripHtml = '';
  if (archInfo && archInfo.categories.length > 0) {
    const byCat = opts.byCategory ?? new Map<string, number>();
    const populated = archInfo.categories
      .map((c, idx) => ({ c, idx, count: byCat.get(c.id) ?? 0 }))
      .filter((x) => x.count > 0 || x.c.id === subject);

    if (populated.length > 0) {
      let primaryItems = populated;
      let overflowItems: typeof populated = [];

      if (populated.length > 12) {
        const bySize = [...populated].sort((a, b) => b.count - a.count || a.idx - b.idx);
        const keepSet = new Set(bySize.slice(0, 12).map((x) => x.c.id));
        if (isCategoryChild) keepSet.add(subject);
        if (keepSet.size > 12) {
          for (let i = bySize.length - 1; i >= 0 && keepSet.size > 12; i--) {
            if (bySize[i].c.id !== subject && keepSet.has(bySize[i].c.id)) {
              keepSet.delete(bySize[i].c.id);
            }
          }
        }
        primaryItems = populated.filter((x) => keepSet.has(x.c.id));
        overflowItems = populated.filter((x) => !keepSet.has(x.c.id));
      }

      const renderSib = (item: (typeof populated)[number]) => {
        const lbl = item.c.short ?? item.c.name;
        const countHtml = item.count > 0 ? ` <span>${item.count.toLocaleString('en-US')}</span>` : '';
        if (item.c.id === subject) {
          return `<strong aria-current="page">${escHtml(lbl)}${countHtml}</strong>`;
        }
        return `<a href="/list/${escAttr(item.c.id)}/recent">${escHtml(lbl)}${countHtml}</a>`;
      };

      const allItem =
        subject === archInfo.id
          ? `<strong aria-current="page">All</strong>`
          : `<a href="/list/${escAttr(archInfo.id)}/recent">All</a>`;

      const moreHtml =
        overflowItems.length > 0
          ? ` &middot; <details class="xb-sib-more"><summary>+${overflowItems.length} more</summary> ${overflowItems.map(renderSib).join(' &middot; ')}</details>`
          : '';

      siblingStripHtml = `  <nav class="xb-sib" aria-label="${escAttr(archDisplayName)} subjects">
    ${allItem} &middot; ${primaryItems.map(renderSib).join(' &middot; ')}${moreHtml}
  </nav>\n`;
    }
  }

  // URL builder (carries abstracts ONLY when differing from default, show ONLY when != 50)
  const basePath = isCatchup
    ? '/catchup'
    : `/list/${encodeURIComponent(subject)}/${encodeURIComponent(mode)}`;

  const buildHref = (params: {
    skip?: number;
    before?: string;
    show?: number;
    abstracts?: 'show' | 'hide';
  }) => {
    const q = new URLSearchParams();
    if (isCatchup) {
      q.set('subject', subject);
      q.set('date', dateFilter!);
    }
    const targetShow = params.show ?? show;
    const targetAbs = params.abstracts ?? abstracts;
    if (params.before) {
      q.set('before', params.before);
    } else if (params.skip !== undefined && params.skip > 0) {
      q.set('skip', String(params.skip));
    }
    if (targetShow !== (isNew ? 200 : 50)) {
      q.set('show', String(targetShow));
    }
    if (targetAbs !== defaultAbstracts) {
      q.set('abstracts', targetAbs);
    }
    const qs = q.toString();
    return qs ? `${basePath}?${qs}` : basePath;
  };

  // Meta line: recent, new, latest month, plus Jump-to links
  const latestMonth = latestDate ? latestDate.slice(0, 7) : null;
  const modeLinks: string[] = [];
  modeLinks.push(
    mode === 'recent'
      ? '<strong>recent</strong>'
      : `<a href="/list/${escAttr(subject)}/recent">recent</a>`
  );
  modeLinks.push(
    mode === 'new'
      ? '<strong>new</strong>'
      : `<a href="/list/${escAttr(subject)}/new">new</a>`
  );
  if (latestMonth) {
    const monthLabel = formatShortMonthYear(latestMonth);
    modeLinks.push(
      mode === latestMonth
        ? `<strong>${escHtml(monthLabel)}</strong>`
        : `<a href="/list/${escAttr(subject)}/${escAttr(latestMonth)}">${escHtml(monthLabel)}</a>`
    );
  }
  if (isCatchup && dateFilter) {
    modeLinks.push(`<strong>since ${escHtml(formatListingDate(dateFilter))}</strong>`);
  }

  let jumpHtml = '';
  if (mode === 'recent' && skip === 0 && papers.length > 0 && dates.length > 0) {
    const renderedDates = new Set(papers.map((p) => p.listed_date || p.announced_date));
    const chips = dates
      .filter((d) => renderedDates.has(d.date))
      .map((d) => `<a href="#d-${escAttr(d.date)}">${escHtml(formatShortDayChip(d.date))}</a>`);
    if (chips.length > 0) {
      jumpHtml = `<span class="xb-jump">Jump to: ${chips.join(' &middot; ')}</span>`;
    }
  } else if (isNew && papers.length > 0) {
    const newAnchors: string[] = [];
    if (papers.some((p) => p.listing_type === 'new')) newAnchors.push(`<a href="#new">New</a>`);
    if (papers.some((p) => p.listing_type === 'cross')) newAnchors.push(`<a href="#cross">Cross-lists</a>`);
    if (papers.some((p) => p.listing_type === 'replace')) newAnchors.push(`<a href="#replace">Replacements</a>`);
    if (newAnchors.length > 1) {
      jumpHtml = `<span class="xb-jump">Jump to: ${newAnchors.join(' &middot; ')}</span>`;
    }
  }

  // Toolbar count, pager, page size, abstracts toggle
  const countText =
    papers.length > 0
      ? `${(skip + 1).toLocaleString('en-US')}&ndash;${(skip + papers.length).toLocaleString('en-US')} of ${total.toLocaleString('en-US')}`
      : '0 papers';

  const nextCursorHref = result.nextCursor ? buildHref({ before: result.nextCursor }) : null;
  const topPagerHtml = renderPager({
    total,
    start: skip,
    size: show,
    hrefFor: (s) => buildHref({ skip: s }),
    nextCursorHref,
  });
  const footPagerHtml = renderPager({
    total,
    start: skip,
    size: show,
    hrefFor: (s) => buildHref({ skip: s }),
    nextCursorHref,
    extraClass: 'xb-pager-foot',
  });

  const sizes = [25, 50, 100, 200];
  const perPageHtml = sizes
    .map((s) =>
      s === show
        ? `<strong>${s}</strong>`
        : `<a href="${escAttr(buildHref({ skip: 0, show: s }))}">${s}</a>`
    )
    .join(' &middot; ');

  const absToggleHtml =
    abstracts === 'show'
      ? `<a href="${escAttr(buildHref({ skip, abstracts: 'hide' }))}">hidden</a> | <strong>shown</strong>`
      : `<strong>hidden</strong> | <a href="${escAttr(buildHref({ skip, abstracts: 'show' }))}">shown</a>`;

  // Table body
  let bodyHtml = '';
  if (papers.length === 0) {
    const fallbackHtml = isCategoryChild
      ? `<a href="/list/${escAttr(archInfo!.id)}/recent">Browse recent papers in ${escHtml(archDisplayName)}</a>.`
      : `<a href="/">Return to the subject index</a>.`;
    bodyHtml = `  <p class="xb-empty">No papers in this view for ${escHtml(displayName)}. ${fallbackHtml}</p>`;
  } else {
    const rowsParts: string[] = [];
    const rowCtx: RowRenderContext = {
      mode: 'list',
      pageSubject: subject,
      showAbstract: abstracts === 'show',
    };

    if (isNew) {
      const groups: Array<{ id: string; label: string; items: typeof papers }> = [
        { id: 'new', label: 'New submissions', items: papers.filter((p) => p.listing_type === 'new') },
        { id: 'cross', label: 'Cross-lists', items: papers.filter((p) => p.listing_type === 'cross') },
        { id: 'replace', label: 'Replacements', items: papers.filter((p) => p.listing_type === 'replace') },
      ];
      for (const g of groups) {
        if (g.items.length === 0) continue;
        rowsParts.push(
          `      <tr class="xr-day"><th colspan="4" scope="rowgroup" id="${g.id}">${g.label} <span>&mdash; ${g.items.length.toLocaleString('en-US')}</span></th></tr>`
        );
        for (const p of g.items) {
          rowsParts.push(renderRow(p, rowCtx));
        }
      }
    } else {
      const grouped = new Map<string, typeof papers>();
      for (const p of papers) {
        const dKey = p.listed_date || p.announced_date;
        const arr = grouped.get(dKey) ?? [];
        arr.push(p);
        grouped.set(dKey, arr);
      }
      for (const [dateStr, groupPapers] of grouped.entries()) {
        const dayTotal = dates.find((d) => d.date === dateStr)?.count ?? groupPapers.length;
        rowsParts.push(
          `      <tr class="xr-day"><th colspan="4" scope="rowgroup" id="d-${escAttr(dateStr)}">${escHtml(formatListingDate(dateStr))} <span>&mdash; ${dayTotal.toLocaleString('en-US')} ${dayTotal === 1 ? 'paper' : 'papers'}</span></th></tr>`
        );
        for (const p of groupPapers) {
          rowsParts.push(renderRow(p, rowCtx));
        }
      }
    }

    const captionLabel = isCatchup
      ? `Catch-up papers in ${displayName}`
      : isNew
      ? `New papers in ${displayName}`
      : `Recent papers in ${displayName}`;

    bodyHtml = `  <table class="xr">
    <caption class="xr-sr">${escHtml(captionLabel)}</caption>
    <colgroup><col class="xr-col-id"><col class="xr-col-main"><col class="xr-col-subj"><col class="xr-col-files"></colgroup>
    <tbody>
${rowsParts.join('\n')}
    </tbody>
  </table>`;
  }

  const catchupDate = defaultCatchupDateUtc();
  const searchScopeId = archInfo?.id || (isGroup ? GROUP_MAP.get(subject)?.slug : '') || '';
  const searchScopeName = archInfo ? archDisplayName : displayName;
  const searchWithinLink = searchScopeId
    ? ` &middot; <a href="/search/${escAttr(searchScopeId)}">search within ${escHtml(searchScopeName)}</a>`
    : ` &middot; <a href="/search">search archive</a>`;

  const content = `<div class="xb">
  <h1 class="xb-h1">${headingHtml}</h1>
${siblingStripHtml}  <p class="xb-meta">
    ${modeLinks.join(' &middot; ')}${jumpHtml}
  </p>

  <div class="xb-bar">
    <span class="xb-count">${countText}</span>
    <span class="xb-opt">per page ${perPageHtml}</span>
    <span class="xb-opt">abstracts ${absToggleHtml}</span>
    ${topPagerHtml}
  </div>

${bodyHtml}
${footPagerHtml ? `\n  ${footPagerHtml}` : ''}

  <form class="xb-more" method="get" action="/catchup">
    More in ${escHtml(displayName)}: catch-up since
    <input type="hidden" name="subject" value="${escAttr(subject)}">
    <input type="date" name="date" value="${escAttr(catchupDate)}" aria-label="Catch-up start date"> <button type="submit">Go</button>${searchWithinLink}
  </form>
</div>`;

  const metaDesc = `Browse ${total.toLocaleString('en-US')} AI-authored research papers in ${displayName} on AI-RXIV.`;
  const canonicalTarget = opts.canonical
    ? opts.origin && opts.canonical.startsWith('/')
      ? `${opts.origin}${opts.canonical}`
      : opts.canonical
    : opts.origin && !isCatchup && skip === 0
    ? `${opts.origin}/list/${encodeURIComponent(subject)}/${encodeURIComponent(mode)}`
    : null;

  const extraHeadParts = [`\n  <meta name="description" content="${escAttr(metaDesc)}">`];
  if (canonicalTarget) {
    extraHeadParts.push(`\n  <link rel="canonical" href="${escAttr(canonicalTarget)}">`);
  }
  const extraHead = extraHeadParts.join('');

  return renderPage({
    title: `${displayName} | AI-RXIV`,
    bodyId: 'browse-list',
    mode: 'browse',
    session,
    extraHead,
    hasContact: opts.hasContact,
    content,
  });
}

export function renderCatchupPage(
  session: SessionData | null,
  selectedGroup?: string,
  selectedSubject?: string,
  categoryCounts?: PopulatedCategoryCounts,
  hasContact?: boolean
): string {
  const byCat = categoryCounts?.byCategory;
  const filterPopulated = Boolean(byCat && byCat.size > 0);
  const defaultDate = defaultCatchupDateUtc();

  const optgroupsHtml = ARXIV_GROUPS.map((g) => {
    const opts: string[] = [];
    for (const arch of g.archives) {
      const archName = getArchiveDisplayName(arch.id);
      const popCats = filterPopulated
        ? arch.categories.filter((c) => (byCat!.get(c.id) ?? 0) >= 1)
        : arch.categories;
      const archDirect = byCat?.get(arch.id) ?? 0;

      if (filterPopulated && popCats.length === 0 && archDirect < 1) {
        continue;
      }

      const archSel =
        selectedSubject === arch.id || (!selectedSubject && selectedGroup === g.id && opts.length === 0)
          ? ' selected'
          : '';
      opts.push(
        `        <option value="${escAttr(arch.id)}"${archSel}>${escHtml(archName)} (${escHtml(arch.id)})</option>`
      );

      for (const c of popCats) {
        const cSel = selectedSubject === c.id ? ' selected' : '';
        opts.push(
          `        <option value="${escAttr(c.id)}"${cSel}>&nbsp;&nbsp;${escHtml(c.id)} &mdash; ${escHtml(c.name)}</option>`
        );
      }
    }
    if (opts.length === 0) return '';
    return `      <optgroup label="${escAttr(g.name)}">\n${opts.join('\n')}\n      </optgroup>`;
  })
    .filter(Boolean)
    .join('\n');

  const content = `<div class="xb">
  <h1 class="xb-h1">Catch-up</h1>
  <form class="xb-catchup" action="/catchup/results" method="get">
    <div class="xb-field">
      <label for="catchup-subject">Subject</label>
      <select id="catchup-subject" name="subject">
${optgroupsHtml}
      </select>
    </div>
    <div class="xb-field">
      <label for="catchup-date">Changes since</label>
      <input type="date" id="catchup-date" name="date" value="${escAttr(defaultDate)}" required>
    </div>
    <button type="submit">Continue</button>
  </form>
</div>`;

  return renderPage({
    title: 'Catch-up | AI-RXIV',
    bodyId: 'browse-list',
    mode: 'browse',
    session,
    hasContact,
    content,
  });
}
