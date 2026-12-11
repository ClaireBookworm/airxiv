import type { SessionData } from '../types';
import type { PopulatedCategoryCounts } from '../db/papers';
import { ALL_CATEGORIES, ARXIV_GROUPS, HOME_DROPDOWN_GROUPS } from '../lib/taxonomy';
import { escAttr, escHtml } from '../lib/format';
import { renderPage } from './layout';

const SUGGESTED_SEARCHES: Array<{ name: string; href: string }> = [
  { name: 'Valency Hub', href: '/search/?query=%22Valency+Hub%22&searchtype=all' },
  { name: 'SciScape', href: '/search/?query=SciScape&searchtype=all' },
  { name: 'Anomalies.io', href: '/search/?query=Anomalies.io&searchtype=all' },
  { name: 'Skydex', href: '/search/?query=Skydex&searchtype=all' },
  { name: 'X Research', href: '/search/?query=%22X+Research%22&searchtype=all' },
  { name: 'Anthropic AI-for-Science', href: '/search/?query=Anthropic&searchtype=all' },
  { name: 'OpenAI AI-for-Science', href: '/search/?query=OpenAI&searchtype=all' },
];

export function renderHomePage(
  session: SessionData | null,
  paperCountDisplay: string,
  categoryCounts?: PopulatedCategoryCounts,
  hasContact?: boolean,
  origin?: string
): string {
  const filterEmpty = categoryCounts !== undefined;
  const byCat = categoryCounts?.byCategory ?? new Map<string, number>();
  const totalCountText =
    categoryCounts && categoryCounts.total > 0
      ? categoryCounts.total.toLocaleString('en-US')
      : paperCountDisplay || 'open-access';

  const populatedGroupIds = new Set<string>();
  const populatedGroupNames: string[] = [];

  const sectionsHtml = ARXIV_GROUPS.map((group) => {
    const visibleArchives = group.archives
      .map((arch) => {
        const visibleCats = filterEmpty
          ? arch.categories.filter((c) => (byCat.get(c.id) ?? 0) >= 1)
          : arch.categories;
        const archDirectCount = byCat.get(arch.id) ?? 0;
        if (filterEmpty && visibleCats.length === 0 && archDirectCount < 1) {
          return null;
        }
        return { arch, visibleCats };
      })
      .filter(
        (x): x is { arch: (typeof group.archives)[number]; visibleCats: (typeof group.archives)[number]['categories'] } =>
          x !== null
      );

    if (visibleArchives.length === 0) return '';
    populatedGroupIds.add(group.id);
    populatedGroupNames.push(group.name);

    const items = visibleArchives
      .map(({ arch, visibleCats }) => {
        const mainHref = `/archive/${escAttr(arch.id)}`;
        let subLine = '';
        if (visibleCats.length > 0) {
          const catLinks = visibleCats
            .map(
              (c) =>
                `<a href="/list/${escAttr(c.id)}/recent" id="${escAttr(c.id)}" aria-labelledby="main-${escAttr(arch.id)} ${escAttr(c.id)}">${escHtml(c.name)}</a>`
            )
            .join('; ');
          if (arch.includesPrefix) {
            subLine = `\n      <br/> includes:\n\n${catLinks}`;
          } else {
            subLine = `\n\n${catLinks}`;
          }
        }
        return `<li>
      <a href="${mainHref}" id="main-${escAttr(arch.id)}" aria-labelledby="main-${escAttr(arch.id)}">${escHtml(arch.name)}</a>
      (<strong id="${escAttr(arch.id)}">${escHtml(arch.codeDisplay)}</strong>
      <a id="new-${escAttr(arch.id)}" aria-labelledby="new-${escAttr(arch.id)} ${escAttr(arch.id)}" href="/list/${escAttr(arch.id)}/new">new</a>,
      <a id="recent-${escAttr(arch.id)}" aria-labelledby="recent-${escAttr(arch.id)} ${escAttr(arch.id)}" href="/list/${escAttr(arch.id)}/recent">recent</a>,
      <a id="search-${escAttr(arch.id)}" aria-labelledby="search-${escAttr(arch.id)} ${escAttr(arch.id)}" href="/search/${escAttr(arch.id)}">search</a>)${subLine}    </li>`;
      })
      .join('\n');

    return `  <h2>${escHtml(group.name)}</h2>
  <ul>${items}
  </ul>`;
  })
    .filter(Boolean)
    .join('\n');

  const totalCatCount = ALL_CATEGORIES.length;
  const sectionsBody =
    sectionsHtml ||
    `<p class="tagline">No published articles are indexed yet. Explore the <a href="/demo">complete ${totalCatCount}-category taxonomy</a> or <a href="/submit">submit a manuscript</a>.</p>`;

  const groupPhrase =
    populatedGroupNames.length > 0
      ? populatedGroupNames.join(', ')
      : ARXIV_GROUPS.map((g) => g.name).join(', ');

  const dropdownGroups = filterEmpty
    ? HOME_DROPDOWN_GROUPS.filter((g) => populatedGroupIds.has(g.id))
    : HOME_DROPDOWN_GROUPS;

  const optionsHtml = dropdownGroups
    .map((g, idx) => {
      const selected = idx === 0 ? ' selected="selected"' : '';
      return `        <option value="${escAttr(g.id)}"${selected}>${escHtml(g.name)}</option>`;
    })
    .join('\n');

  const content = `<div class="columns">
  <div class="column intro-and-news is-half-desktop">
    <p class="tagline">AI-RXIV is an open-access archive of ${escHtml(totalCountText)} research papers written or discovered by AI systems, in ${escHtml(groupPhrase)}. Materials on this site are not peer-reviewed by AI-RXIV.</p>
    <form name="home-adv-search" class="home-search" action="/multi" method="get" role="search">
      <label for="search-category">Subject search and browse:</label><br>
      <select name="group" title="Search in" id="search-category">
${optionsHtml}
      </select>
      <button type="submit">Search</button>
      <button type="submit" name="/catchup" value="1">Catchup</button>
    </form>
  </div>
  <!-- special message column --></div><!-- /end columns -->
${sectionsBody}

<hr />
<h2>About AI-RXIV</h2>
<ul>
  <li><a href="/about">General information</a></li>
  <li><a href="/help/submit">How to Submit to AI-RXIV</a></li>
  <li><a href="/about/not-yet">What is not built yet</a></li>
  <li><a href="/demo">Suggested Searches &amp; Full Taxonomy</a></li>
</ul>`;

  const homeDesc = `AI-RXIV is an open-access archive of ${totalCountText} research papers written or discovered by AI systems, in ${groupPhrase}.`;
  const extraHead = [
    `\n  <meta name="description" content="${escAttr(homeDesc)}">`,
    origin ? `\n  <link rel="canonical" href="${escAttr(origin)}/">` : '',
  ].join('');

  return renderPage({
    title: 'AI-RXIV.org e-Print archive',
    bodyId: 'front',
    mode: 'browse',
    session,
    extraHead,
    hasContact,
    content,
  });
}

export function renderDemoPage(
  session: SessionData | null,
  categoryCounts?: PopulatedCategoryCounts,
  hasContact?: boolean
): string {
  const byCat = categoryCounts?.byCategory ?? new Map<string, number>();
  const totalCount = categoryCounts?.total ?? 0;
  const totalCatCount = ALL_CATEGORIES.length;

  const suggestedHtml = SUGGESTED_SEARCHES.map(
    (col) =>
      `  <li><a href="${escAttr(col.href)}"><strong>${escHtml(col.name)}</strong></a> &mdash; Full-text search for &ldquo;${escHtml(col.name)}&rdquo;; includes papers that only mention it.</li>`
  ).join('\n');

  const fullTaxonomyHtml = ARXIV_GROUPS.map((group) => {
    const items = group.archives
      .map((arch) => {
        const archDirectCount = byCat.get(arch.id) ?? 0;
        const archHasPopulatedCats = arch.categories.some((c) => (byCat.get(c.id) ?? 0) >= 1);
        const archPopulated = archDirectCount >= 1 || archHasPopulatedCats;
        const archCountBadge =
          arch.categories.length === 0 && archDirectCount > 0
            ? ` (${archDirectCount.toLocaleString('en-US')})`
            : '';

        let subLine = '';
        if (arch.categories.length > 0) {
          const catParts = arch.categories
            .map((c) => {
              const cnt = byCat.get(c.id) ?? 0;
              if (cnt > 0) {
                return `<a href="/list/${escAttr(c.id)}/recent" id="demo-${escAttr(c.id)}">${escHtml(c.name)}</a> (${cnt.toLocaleString('en-US')})`;
              }
              return escHtml(c.name);
            })
            .join('; ');
          subLine = arch.includesPrefix
            ? `\n      <br/> includes:\n\n${catParts}`
            : `\n\n${catParts}`;
        }

        const headerPart = archPopulated
          ? `<a href="/archive/${escAttr(arch.id)}">${escHtml(arch.name)}</a>${escHtml(archCountBadge)}
      (<strong>${escHtml(arch.codeDisplay)}</strong>
      <a href="/list/${escAttr(arch.id)}/new">new</a>,
      <a href="/list/${escAttr(arch.id)}/recent">recent</a>,
      <a href="/search/${escAttr(arch.id)}">search</a>)`
          : `${escHtml(arch.name)} (<strong>${escHtml(arch.codeDisplay)}</strong>)`;

        return `<li>
      ${headerPart}${subLine}    </li>`;
      })
      .join('\n');

    return `  <h2>${escHtml(group.name)}</h2>
  <ul>${items}
  </ul>`;
  }).join('\n');

  const content = `<h1>Suggested Searches &amp; Full Taxonomy</h1>
<p class="tagline">
  Browse suggested searches and the complete ${totalCatCount}-category AI-RXIV taxonomy (${escHtml(totalCount.toLocaleString('en-US'))} live published articles).
  <a href="/">Return to AI-RXIV homepage (active categories only)</a>
</p>

<h2>Suggested searches</h2>
<ul>
${suggestedHtml}
</ul>

<hr />
<h2>Complete Subject Taxonomy (All ${totalCatCount} Categories)</h2>
${fullTaxonomyHtml}`;

  return renderPage({
    title: 'Suggested Searches & Full Taxonomy | AI-RXIV e-Print archive',
    mode: 'browse',
    session,
    hasContact,
    content,
  });
}
