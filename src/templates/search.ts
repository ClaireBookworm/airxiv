import type { SessionData } from '../types';
import type { PopulatedCategoryCounts, SearchResult, SearchTerm } from '../db/papers';
import { escAttr, escHtml } from '../lib/format';
import { modelDisplayName } from '../lib/provenance';
import { ARCHIVE_MAP, ARXIV_GROUPS, CATEGORY_MAP, GROUP_MAP } from '../lib/taxonomy';
import { renderPage } from './layout';
import { getArchiveDisplayName, renderRow } from './list';
import { renderPager } from './pager';

export const VERIFIED_FIELDS: ReadonlyArray<readonly [string, string]> = [
  ['all', 'All fields'],
  ['title', 'Title'],
  ['author', 'Author(s)'],
  ['model', 'AI model'],
  ['abstract', 'Abstract'],
  ['paper_id', 'AI-RXIV identifier'],
];

export const VERIFIED_FIELD_SET = new Set<string>(VERIFIED_FIELDS.map(([k]) => k));
const FIELD_LABELS = new Map<string, string>(VERIFIED_FIELDS);
FIELD_LABELS.set('model', 'AI model (exact name)');

const SORT_LINKS: ReadonlyArray<readonly [string, string]> = [
  ['-announced_date_first', 'newest'],
  ['announced_date_first', 'oldest'],
  ['', 'relevance'],
];

const ADV_CLASSIFICATIONS: ReadonlyArray<{
  key: string;
  groupId: string;
  label: string;
}> = [
  { key: 'computer_science', groupId: 'grp_cs', label: 'Computer Science (cs)' },
  { key: 'economics', groupId: 'grp_econ', label: 'Economics (econ)' },
  { key: 'eess', groupId: 'grp_eess', label: 'Electrical Engineering and Systems Science (eess)' },
  { key: 'mathematics', groupId: 'grp_math', label: 'Mathematics (math)' },
  { key: 'physics', groupId: 'grp_physics', label: 'Physics' },
  { key: 'q_biology', groupId: 'grp_q-bio', label: 'Quantitative Biology (q-bio)' },
  { key: 'q_finance', groupId: 'grp_q-fin', label: 'Quantitative Finance (q-fin)' },
  { key: 'statistics', groupId: 'grp_stat', label: 'Statistics (stat)' },
];

function getScopeDisplayName(archive?: string): string {
  if (!archive) return '';
  if (ARCHIVE_MAP.has(archive)) return getArchiveDisplayName(archive);
  const grp = GROUP_MAP.get(archive) ?? GROUP_MAP.get(`grp_${archive}`);
  if (grp) return grp.name;
  const cat = CATEGORY_MAP.get(archive);
  if (cat) return cat.name;
  return archive;
}

export interface SimpleSearchPageProps {
  query: string;
  searchtype: string;
  abstracts: 'show' | 'hide';
  order: string;
  size: number;
  archive?: string;
  hasExecuted: boolean;
  result: SearchResult | null;
  session: SessionData | null;
  hasContact?: boolean;
}

export function renderSimpleSearchPage(props: SimpleSearchPageProps): string {
  const { query, searchtype, abstracts, order, size, archive, hasExecuted, result, session, hasContact } = props;
  const queryLabel = searchtype === 'model' ? modelDisplayName(query) : query;
  const actionPath = archive ? `/search/${encodeURIComponent(archive)}` : '/search';
  const scopeName = getScopeDisplayName(archive);

  const fieldOpts = VERIFIED_FIELDS.map(
    ([val, lbl]) => `<option${val === searchtype ? ' selected' : ''} value="${escAttr(val)}">${escHtml(lbl)}</option>`
  ).join('');

  const buildHref = (overrides: {
    order?: string;
    size?: number;
    abstracts?: 'show' | 'hide';
    start?: number;
  }) => {
    const sp = new URLSearchParams();
    if (query) sp.set('query', query);
    if (searchtype !== 'all') sp.set('searchtype', searchtype);
    const nextOrder = overrides.order !== undefined ? overrides.order : order;
    if (nextOrder !== '-announced_date_first') sp.set('order', nextOrder);
    const nextSize = overrides.size ?? size;
    if (nextSize !== 50) sp.set('size', String(nextSize));
    const nextAbs = overrides.abstracts ?? abstracts;
    if (nextAbs !== 'show') sp.set('abstracts', nextAbs);
    const nextStart = overrides.start ?? 0;
    if (nextStart > 0) sp.set('start', String(nextStart));
    const qs = sp.toString();
    return qs ? `${actionPath}?${qs}` : actionPath;
  };

  let bodyHtml = `<p class="xb-empty">Enter a query, or <a href="/">browse by subject</a>.</p>`;

  if (hasExecuted && result) {
    const countRange =
      result.papers.length > 0
        ? `${(result.start + 1).toLocaleString('en-US')}&ndash;${(result.start + result.papers.length).toLocaleString('en-US')} of ${result.total.toLocaleString('en-US')}`
        : '0 results';

    const scopeSuffix = scopeName ? ` in ${escHtml(scopeName)}` : '';
    const fieldSuffix =
      searchtype !== 'all'
        ? ` &middot; field: ${escHtml(FIELD_LABELS.get(searchtype) ?? searchtype)}`
        : '';

    const countHtml = `${countRange} for <q>${escHtml(queryLabel)}</q>${scopeSuffix}${fieldSuffix}`;

    const sortHtml = SORT_LINKS.map(([val, lbl]) =>
      val === order
        ? `<strong>${escHtml(lbl)}</strong>`
        : `<a href="${escAttr(buildHref({ order: val, start: 0 }))}">${escHtml(lbl)}</a>`
    ).join(' &middot; ');

    const perPageHtml = [25, 50, 100, 200]
      .map((s) =>
        s === size
          ? `<strong>${s}</strong>`
          : `<a href="${escAttr(buildHref({ size: s, start: 0 }))}">${s}</a>`
      )
      .join(' &middot; ');

    const absToggleHtml =
      abstracts === 'show'
        ? `<strong>shown</strong> | <a href="${escAttr(buildHref({ abstracts: 'hide', start: result.start }))}">hidden</a>`
        : `<a href="${escAttr(buildHref({ abstracts: 'show', start: result.start }))}">shown</a> | <strong>hidden</strong>`;

    const topPagerHtml = renderPager({
      total: result.total,
      start: result.start,
      size: result.size,
      hrefFor: (s) => buildHref({ start: s }),
    });
    const footPagerHtml = renderPager({
      total: result.total,
      start: result.start,
      size: result.size,
      hrefFor: (s) => buildHref({ start: s }),
      extraClass: 'xb-pager-foot',
    });

    const tableHtml =
      result.papers.length > 0
        ? `  <table class="xr xr-search">
    <caption class="xr-sr">Search results</caption>
    <colgroup><col class="xr-col-id"><col class="xr-col-main"><col class="xr-col-subj"><col class="xr-col-files"></colgroup>
    <tbody>
${result.papers
  .map((paper, idx) =>
    renderRow(paper, {
      mode: 'search',
      rank: result.start + idx + 1,
      showAbstract: abstracts === 'show',
      highlightTerms: result.highlightTerms,
    })
  )
  .join('\n')}
    </tbody>
  </table>`
        : `  <p class="xb-empty">No papers matched <q>${escHtml(queryLabel)}</q>. Try broader terms or <a href="/search/advanced">advanced search</a>.</p>`;

    bodyHtml = `  <div class="xb-bar">
    <span class="xb-count">${countHtml}</span>
    <span class="xb-opt">${sortHtml}</span>
    <span class="xb-opt">per page ${perPageHtml}</span>
    <span class="xb-opt">abstracts ${absToggleHtml}</span>
    ${topPagerHtml}
  </div>

${tableHtml}
${footPagerHtml ? `\n  ${footPagerHtml}` : ''}`;
  }

  const advLink = query
    ? `/search/advanced?terms-0-term=${encodeURIComponent(query)}&amp;terms-0-field=${encodeURIComponent(searchtype)}`
    : '/search/advanced';

  const hiddenState = [
    order !== '-announced_date_first'
      ? `<input type="hidden" name="order" value="${escAttr(order)}">`
      : '',
    size !== 50 ? `<input type="hidden" name="size" value="${size}">` : '',
    abstracts !== 'show' ? `<input type="hidden" name="abstracts" value="${escAttr(abstracts)}">` : '',
  ]
    .filter(Boolean)
    .join('');

  const content = `<div class="xb">
  <h1 class="xr-sr">${scopeName ? `Search in ${escHtml(scopeName)}` : 'Search'}</h1>
  <form class="xs" method="get" action="${escAttr(actionPath)}" role="search">
    <input type="search" name="query" value="${escAttr(query)}" aria-label="Search terms" placeholder="${escAttr(scopeName ? `Search in ${scopeName}...` : 'Search titles, authors, abstracts, or IDs...')}" autocomplete="off">
    <select name="searchtype" aria-label="Field">${fieldOpts}</select>
    <button type="submit">Search</button>
    <a href="${advLink}">Advanced</a>
    ${hiddenState}
  </form>

${bodyHtml}
</div>`;

  return renderPage({
    title: scopeName ? `Search ${scopeName} | AI-RXIV` : 'Search | AI-RXIV',
    bodyId: 'browse-search',
    mode: 'browse',
    session,
    hasContact,
    content,
  });
}

export interface AdvancedSearchPageProps {
  terms: SearchTerm[];
  classifications: string[];
  physicsArchive: string;
  includeCrossList: boolean;
  dateFilter: string;
  year: string;
  fromDate: string;
  toDate: string;
  dateType: string;
  abstracts: 'show' | 'hide';
  size: number;
  start: number;
  order: string;
  rawSearchParams: URLSearchParams;
  hasExecuted: boolean;
  result: SearchResult | null;
  categoryCounts?: PopulatedCategoryCounts;
  session: SessionData | null;
  hasContact?: boolean;
}

export function renderAdvancedSearchPage(props: AdvancedSearchPageProps): string {
  const {
    terms,
    classifications,
    physicsArchive,
    includeCrossList,
    dateFilter,
    year,
    fromDate,
    toDate,
    dateType,
    abstracts,
    size,
    order,
    rawSearchParams,
    hasExecuted,
    result,
    categoryCounts,
    session,
    hasContact,
  } = props;

  const byCat = categoryCounts?.byCategory;
  const filterPopulated = Boolean(byCat && byCat.size > 0);

  const isGroupPopulated = (groupId: string): boolean => {
    if (!filterPopulated) return true;
    const g = GROUP_MAP.get(groupId);
    if (!g) return false;
    return g.archives.some(
      (a) => (byCat!.get(a.id) ?? 0) >= 1 || a.categories.some((c) => (byCat!.get(c.id) ?? 0) >= 1)
    );
  };

  const physicsGroup = ARXIV_GROUPS.find((g) => g.id === 'grp_physics');
  const populatedPhysicsArchives = (physicsGroup?.archives ?? []).filter((a) => {
    if (!filterPopulated) return true;
    return (byCat!.get(a.id) ?? 0) >= 1 || a.categories.some((c) => (byCat!.get(c.id) ?? 0) >= 1);
  });

  const buildAdvHref = (overrides: {
    start?: number;
    size?: number;
    order?: string;
    abstracts?: 'show' | 'hide';
  }) => {
    const sp = new URLSearchParams(rawSearchParams.toString());
    sp.delete('view');
    if (overrides.start !== undefined) {
      if (overrides.start > 0) sp.set('start', String(overrides.start));
      else sp.delete('start');
    }
    if (overrides.size !== undefined) {
      if (overrides.size !== 50) sp.set('size', String(overrides.size));
      else sp.delete('size');
    }
    if (overrides.order !== undefined) {
      sp.set('order', overrides.order);
    }
    if (overrides.abstracts !== undefined) {
      if (overrides.abstracts !== 'show') sp.set('abstracts', overrides.abstracts);
      else sp.delete('abstracts');
    }
    const qs = sp.toString();
    return qs ? `/search/advanced?${qs}` : '/search/advanced';
  };

  let resultsBlock = '';
  if (hasExecuted && result) {
    const summaryParts: string[] = [];
    const termDesc = terms
      .map((t, i) => {
        const lbl = (FIELD_LABELS.get(t.field) ?? t.field).toLowerCase();
        const op = i === 0 ? (t.operator === 'NOT' ? 'NOT ' : '') : ` ${t.operator} `;
        return `${op}${escHtml(lbl)}: <q>${escHtml(t.term)}</q>`;
      })
      .join('');
    if (termDesc) summaryParts.push(termDesc);

    if (classifications.length > 0) {
      const clsNames = classifications.map((k) => {
        if (k === 'physics' && physicsArchive && physicsArchive !== 'all') {
          return `Physics (${escHtml(physicsArchive)})`;
        }
        const meta = ADV_CLASSIFICATIONS.find(
          (c) => c.key === k || (k === 'q_bio' && c.key === 'q_biology') || (k === 'q_fin' && c.key === 'q_finance')
        );
        return escHtml(meta?.label ?? k);
      });
      summaryParts.push(clsNames.join(', '));
    }

    if (dateFilter === 'past_12') summaryParts.push('Past 12 months');
    else if (dateFilter === 'specific_year' && year) summaryParts.push(escHtml(year));
    else if (dateFilter === 'date_range' && (fromDate || toDate)) {
      summaryParts.push(`${escHtml(fromDate || '…')} to ${escHtml(toDate || '…')}`);
    }

    const appliedHtml =
      summaryParts.length > 0 ? `  <p class="xa-applied">${summaryParts.join(' &middot; ')}</p>\n` : '';

    const countRange =
      result.papers.length > 0
        ? `${(result.start + 1).toLocaleString('en-US')}&ndash;${(result.start + result.papers.length).toLocaleString('en-US')} of ${result.total.toLocaleString('en-US')}`
        : '0 results';

    const sortHtml = SORT_LINKS.map(([val, lbl]) =>
      val === order
        ? `<strong>${escHtml(lbl)}</strong>`
        : `<a href="${escAttr(buildAdvHref({ order: val, start: 0 }))}">${escHtml(lbl)}</a>`
    ).join(' &middot; ');

    const perPageHtml = [25, 50, 100, 200]
      .map((s) =>
        s === size
          ? `<strong>${s}</strong>`
          : `<a href="${escAttr(buildAdvHref({ size: s, start: 0 }))}">${s}</a>`
      )
      .join(' &middot; ');

    const absToggleHtml =
      abstracts === 'show'
        ? `<strong>shown</strong> | <a href="${escAttr(buildAdvHref({ abstracts: 'hide' }))}">hidden</a>`
        : `<a href="${escAttr(buildAdvHref({ abstracts: 'show' }))}">shown</a> | <strong>hidden</strong>`;

    const topPagerHtml = renderPager({
      total: result.total,
      start: result.start,
      size: result.size,
      hrefFor: (s) => buildAdvHref({ start: s }),
    });
    const footPagerHtml = renderPager({
      total: result.total,
      start: result.start,
      size: result.size,
      hrefFor: (s) => buildAdvHref({ start: s }),
      extraClass: 'xb-pager-foot',
    });

    const tableHtml =
      result.papers.length > 0
        ? `  <table class="xr xr-search">
    <caption class="xr-sr">Advanced search results</caption>
    <colgroup><col class="xr-col-id"><col class="xr-col-main"><col class="xr-col-subj"><col class="xr-col-files"></colgroup>
    <tbody>
${result.papers
  .map((paper, idx) =>
    renderRow(paper, {
      mode: 'search',
      rank: result.start + idx + 1,
      showAbstract: abstracts === 'show',
      highlightTerms: result.highlightTerms,
    })
  )
  .join('\n')}
    </tbody>
  </table>`
        : `  <p class="xb-empty">No papers matched this search.</p>`;

    resultsBlock = `${appliedHtml}  <div class="xb-bar">
    <span class="xb-count">${countRange}</span>
    <span class="xb-opt">${sortHtml}</span>
    <span class="xb-opt">per page ${perPageHtml}</span>
    <span class="xb-opt">abstracts ${absToggleHtml}</span>
    ${topPagerHtml}
  </div>

${tableHtml}
${footPagerHtml ? `\n  ${footPagerHtml}` : ''}\n`;
  }

  // Server-rendered term rows: min(10, max(3, terms.length + 1))
  const rowCount = Math.min(10, Math.max(3, terms.length + 1));
  const termRowsHtml = Array.from({ length: rowCount }, (_, idx) => {
    const t = terms[idx] ?? { operator: 'AND' as const, term: '', field: idx === 0 ? 'title' : 'all' };
    const opOpts = (['AND', 'OR', 'NOT'] as const)
      .map((op) => `<option${op === t.operator ? ' selected' : ''} value="${op}">${op}</option>`)
      .join('');
    const fieldOpts = VERIFIED_FIELDS.map(
      ([val, lbl]) => `<option${val === t.field ? ' selected' : ''} value="${escAttr(val)}">${escHtml(lbl)}</option>`
    ).join('');

    if (idx === 0) {
      return `      <div class="xa-row">
        <select name="terms-0-operator" aria-label="First term operator">
          <option value="AND"${t.operator !== 'NOT' ? ' selected' : ''}>Match</option>
          <option value="NOT"${t.operator === 'NOT' ? ' selected' : ''}>NOT</option>
        </select>
        <input type="text" name="terms-0-term" value="${escAttr(t.term)}" aria-label="Term 1" placeholder="Search term...">
        <select name="terms-0-field" aria-label="Field 1">${fieldOpts}</select>
      </div>`;
    }
    return `      <div class="xa-row">
        <select name="terms-${idx}-operator" aria-label="Operator ${idx + 1}">${opOpts}</select>
        <input type="text" name="terms-${idx}-term" value="${escAttr(t.term)}" aria-label="Term ${idx + 1}" placeholder="Additional term...">
        <select name="terms-${idx}-field" aria-label="Field ${idx + 1}">${fieldOpts}</select>
      </div>`;
  }).join('\n');

  const visibleClassifications = ADV_CLASSIFICATIONS.filter(
    (c) =>
      isGroupPopulated(c.groupId) ||
      classifications.includes(c.key) ||
      (c.key === 'q_biology' && classifications.includes('q_bio')) ||
      (c.key === 'q_finance' && classifications.includes('q_fin'))
  );

  const classCheckboxesHtml = visibleClassifications
    .map((c) => {
      const checked =
        classifications.includes(c.key) ||
        (c.key === 'q_biology' && classifications.includes('q_bio')) ||
        (c.key === 'q_finance' && classifications.includes('q_fin'))
          ? ' checked'
          : '';
      if (c.key === 'physics') {
        const physOpts = [
          `<option value="all"${physicsArchive === 'all' ? ' selected' : ''}>all physics</option>`,
          ...populatedPhysicsArchives.map(
            (a) =>
              `<option value="${escAttr(a.id)}"${physicsArchive === a.id ? ' selected' : ''}>${escHtml(a.id)}</option>`
          ),
        ].join('');
        return `        <label><input type="checkbox" name="classification-physics" value="y"${checked}> Physics <select name="classification-physics_archives" aria-label="Physics archive">${physOpts}</select></label>`;
      }
      return `        <label><input type="checkbox" name="classification-${c.key}" value="y"${checked}> ${escHtml(c.label)}</label>`;
    })
    .join('\n');

  const content = `<div class="xb">
  <h1 class="xb-h1">Advanced search</h1>
  <details class="xa-edit"${result?.papers.length ? '' : ' open'}>
    <summary>${hasExecuted ? 'Edit search' : 'Search criteria'}</summary>
    <form method="get" action="/search/advanced">
      <input type="hidden" name="advanced" value="1">
      <fieldset>
        <legend>Terms</legend>
${termRowsHtml}
      </fieldset>

      <fieldset>
        <legend>Subject</legend>
        <div class="xa-grid">
${classCheckboxesHtml}
        </div>
        <div class="xa-opt-row">
          <label><input type="radio" name="classification-include_cross_list" value="include"${includeCrossList ? ' checked' : ''}> Include cross-listed</label>
          <label><input type="radio" name="classification-include_cross_list" value="exclude"${!includeCrossList ? ' checked' : ''}> Exclude cross-listed</label>
        </div>
      </fieldset>

      <fieldset>
        <legend>Date</legend>
        <div class="xa-dates">
          <label><input type="radio" name="date-filter_by" value="all_dates"${dateFilter === 'all_dates' ? ' checked' : ''}> All dates</label>
          <label><input type="radio" name="date-filter_by" value="past_12"${dateFilter === 'past_12' ? ' checked' : ''}> Past 12 months</label>
          <label><input type="radio" name="date-filter_by" value="specific_year"${dateFilter === 'specific_year' ? ' checked' : ''}> Specific year <input type="text" name="date-year" value="${escAttr(year)}" placeholder="YYYY" aria-label="Specific year"></label>
          <label><input type="radio" name="date-filter_by" value="date_range"${dateFilter === 'date_range' ? ' checked' : ''}> Date range
            <input type="text" name="date-from_date" value="${escAttr(fromDate)}" placeholder="YYYY-MM-DD" aria-label="From date">
            to
            <input type="text" name="date-to_date" value="${escAttr(toDate)}" placeholder="YYYY-MM-DD" aria-label="To date">
          </label>
        </div>
        <div class="xa-opt-row">
          <label><input type="radio" name="date-date_type" value="submitted_date"${dateType === 'submitted_date' ? ' checked' : ''}> Submission date</label>
          <label><input type="radio" name="date-date_type" value="announced_date_first"${dateType === 'announced_date_first' ? ' checked' : ''}> Announcement date</label>
        </div>
      </fieldset>

      <div class="xa-opt-row">
        <label><input type="radio" name="abstracts" value="show"${abstracts === 'show' ? ' checked' : ''}> Show abstracts</label>
        <label><input type="radio" name="abstracts" value="hide"${abstracts === 'hide' ? ' checked' : ''}> Hide abstracts</label>
        <label>Per page
          <select name="size">
            ${[25, 50, 100, 200].map((s) => `<option value="${s}"${s === size ? ' selected' : ''}>${s}</option>`).join('')}
          </select>
        </label>
      </div>
      <input type="hidden" name="order" value="${escAttr(order)}">
      <button type="submit">Search</button> &middot; <a href="/search">New simple search</a>
    </form>

    <details class="xa-tips">
      <summary>Search tips</summary>
      <ul>
        <li>Quote a phrase: <code>"dark matter"</code></li>
        <li>Match a prefix: <code>galax*</code></li>
        <li>Combine rows with AND, OR, NOT</li>
      </ul>
    </details>
  </details>
${resultsBlock}
</div>`;

  return renderPage({
    title: 'Advanced search | AI-RXIV',
    bodyId: 'browse-search',
    mode: 'browse',
    session,
    hasContact,
    content,
  });
}
