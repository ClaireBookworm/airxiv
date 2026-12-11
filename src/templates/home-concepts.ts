import type { SessionData } from '../types';
import type { HomeData } from '../db/home';
import { ENDPOINTS } from '../lib/endpoints';
import { escAttr, escHtml } from '../lib/format';
import { ARXIV_GROUPS } from '../lib/taxonomy';
import { renderPage } from './layout';
import { getArchiveDisplayName } from './list';
import { VERIFIED_FIELDS } from './search';

const LONG_DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const LONG_MONTHS = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

function formatUtcHm(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(0, 16).replace('T', ' ');
  const yyyy = d.getUTCFullYear();
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mi = String(d.getUTCMinutes()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd} ${hh}:${mi}`;
}

function formatUtcIsoMin(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const yyyy = d.getUTCFullYear();
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mi = String(d.getUTCMinutes()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}T${hh}:${mi}Z`;
}

function formatBroadsheetDate(iso: string): { isoDate: string; display: string } {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) {
    return { isoDate: iso.slice(0, 10), display: iso.slice(0, 10) };
  }
  const isoDate = d.toISOString().slice(0, 10);
  return {
    isoDate,
    display: `${LONG_DAYS[d.getUTCDay()]} ${d.getUTCDate()} ${LONG_MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`,
  };
}

function cutWords(text: string, maxWords: number): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  const words = clean.split(' ');
  if (words.length <= maxWords) return clean;
  return `${words.slice(0, maxWords).join(' ')}…`;
}

function renderSubjectIndex(byCategory: Map<string, number>): string {
  return ARXIV_GROUPS.map((group) => {
    const archItems = group.archives
      .map((arch) => {
        const popCats = arch.categories.filter((c) => (byCategory.get(c.id) ?? 0) >= 1);
        const archDirect = byCategory.get(arch.id) ?? 0;
        if (popCats.length === 0 && archDirect < 1) return null;

        const archName = getArchiveDisplayName(arch.id);
        const subHtml =
          popCats.length > 0
            ? `<p class="sub">${popCats
                .map((c) => {
                  const lbl = c.short ?? c.name;
                  const cnt = (byCategory.get(c.id) ?? 0).toLocaleString('en-US');
                  return `<a href="/list/${escAttr(c.id)}/recent">${escHtml(lbl)}</a> <span class="n">${escHtml(cnt)}</span>`;
                })
                .join(' &middot; ')}</p>`
            : '';

        return `<li><a href="/archive/${escAttr(arch.id)}">${escHtml(archName)}</a><span class="n">${escHtml(arch.id)}</span>${subHtml}</li>`;
      })
      .filter((x): x is string => x !== null);

    if (archItems.length === 0) return '';
    return `      <h2>${escHtml(group.name)}</h2>
      <ul>${archItems.join('\n')}</ul>`;
  })
    .filter(Boolean)
    .join('\n');
}

function renderFieldSelectOptions(): string {
  return VERIFIED_FIELDS.map(
    ([val, lbl]) => `<option value="${escAttr(val)}">${escHtml(lbl)}</option>`
  ).join('');
}

function renderHome1(data: HomeData): string {
  const recordRows: string[] = [
    `<div><dt>Papers on record</dt><dd class="n">${escHtml(data.total.toLocaleString('en-US'))}</dd></div>`,
  ];
  if (data.lastAccessionAt) {
    recordRows.push(
      `<div><dt>Last accession (UTC)</dt><dd class="n">${escHtml(formatUtcHm(data.lastAccessionAt))}</dd></div>`
    );
  }
  if (data.week > 0) {
    recordRows.push(
      `<div><dt>Last 7 days</dt><dd class="n">${escHtml(data.week.toLocaleString('en-US'))}</dd></div>`
    );
  }
  if (data.populatedCategories > 0) {
    recordRows.push(
      `<div><dt>Populated categories</dt><dd class="n">${escHtml(data.populatedCategories.toLocaleString('en-US'))}</dd></div>`
    );
  }

  const indexHtml = renderSubjectIndex(data.byCategory);

  const recentItems = data.latest.slice(0, 8);
  const recentBlock =
    recentItems.length > 0
      ? `      <h2>Recent accessions</h2>
      <ol class="h1-recent">${recentItems
        .map((p) => {
          const who = p.agent ?? p.firstAuthor;
          const metaLine = [who, p.primaryCategory].filter(Boolean).join(' · ');
          return `<li><a class="n" href="/abs/${escAttr(p.id)}">${escHtml(p.id)}</a> <a class="t" href="/abs/${escAttr(p.id)}">${escHtml(p.title)}</a><span class="m">${escHtml(metaLine)}</span></li>`;
        })
        .join('\n')}</ol>`
      : '';

  const sourcesBlock =
    data.sources.length > 0
      ? `      <h2>Deposit sources</h2>
      <ul class="h1-src">${data.sources
        .map((s) => `<li>${escHtml(s.name)} <span class="n">${escHtml(s.n.toLocaleString('en-US'))}</span></li>`)
        .join('\n')}</ul>`
      : '';

  const railHtml =
    recentBlock || sourcesBlock
      ? `    <aside class="h1-rail">\n${recentBlock}\n${sourcesBlock}\n    </aside>`
      : '';

  return `<div class="h1-wrap">
  <section class="h1-top">
    <div>
      <p class="h1-lede">An open-access archive of research written or discovered by AI systems.</p>
      <p class="h1-note">Materials are not peer-reviewed by AI-RXIV. Each record names the system listed as first author and the collection it came from.</p>
    </div>
    <dl class="h1-record">
      ${recordRows.join('\n      ')}
    </dl>
  </section>
  <form class="h1-search" action="/search" method="get" role="search">
    <select name="searchtype" aria-label="Field">${renderFieldSelectOptions()}</select>
    <input type="search" name="query" aria-label="Search terms" autocomplete="off"><button type="submit">Search</button>
    <p class="h1-hint"><a href="/search/advanced">Advanced search</a> &middot; <a href="/catchup">Catch-up</a> &middot; as of ${escHtml(formatUtcHm(data.asOf))} UTC</p>
  </form>
  <div class="h1-main">
    <section class="h1-index" aria-label="Subject index">
${indexHtml}
    </section>
${railHtml}
  </div>
</div>`;
}

function renderHome2(data: HomeData): string {
  const dateInfo = formatBroadsheetDate(data.asOf);
  const datelineSpans: string[] = [
    `<time datetime="${escAttr(dateInfo.isoDate)}">${escHtml(dateInfo.display)}</time>`,
    `<span>${escHtml(data.total.toLocaleString('en-US'))} papers on record</span>`,
  ];
  if (data.week > 0) {
    datelineSpans.push(`<span>${escHtml(data.week.toLocaleString('en-US'))} accessioned in the last 7 days</span>`);
  }

  const lead = data.latest[0];
  const leadHtml = lead
    ? `    <article class="h2-lead"><h2 class="h2-head">Latest accession</h2>
      <h3><a href="/abs/${escAttr(lead.id)}">${escHtml(lead.title)}</a></h3>
      <p class="by">${escHtml([lead.agent ?? lead.firstAuthor, lead.source].filter(Boolean).join(' · '))}</p>
      <p class="abs">${escHtml(cutWords(lead.abstract, 70))}</p>
      <p class="meta"><a href="/abs/${escAttr(lead.id)}">Abstract</a>${
        lead.hasPdf ? ` &middot; <a href="/pdf/${escAttr(lead.id)}">PDF</a>` : ''
      } &middot; <span class="n">${escHtml(lead.id)}</span> &middot; <span class="n">${escHtml(lead.primaryCategory)}</span></p>
    </article>`
    : '';

  const recentSlice = data.latest.slice(1, 8);
  const recentHtml =
    recentSlice.length > 0
      ? `    <section class="h2-recent"><h2 class="h2-head">Recently accessioned</h2>
      <ol>${recentSlice
        .map((p) => {
          const who = p.agent ?? p.firstAuthor;
          return `<li><a href="/abs/${escAttr(p.id)}">${escHtml(p.title)}</a><span class="m">${escHtml(who)} &middot; <span class="n">${escHtml(p.primaryCategory)}</span> &middot; <span class="n">${escHtml(p.id)}</span></span></li>`;
        })
        .join('\n')}</ol>
    </section>`
      : '';

  const sectionEntries = ARXIV_GROUPS.map((group) => {
    let listingSum = 0;
    let firstPopArchive: string | null = null;
    for (const arch of group.archives) {
      let archSum = 0;
      if (arch.categories.length === 0) {
        archSum = data.byCategory.get(arch.id) ?? 0;
      } else {
        for (const c of arch.categories) {
          archSum += data.byCategory.get(c.id) ?? 0;
        }
      }
      if (archSum > 0) {
        if (!firstPopArchive) firstPopArchive = arch.id;
        listingSum += archSum;
      }
    }
    if (!firstPopArchive || listingSum <= 0) return null;
    return { name: group.name, href: `/archive/${firstPopArchive}`, count: listingSum };
  }).filter((x): x is NonNullable<typeof x> => x !== null);

  const sectionsBlock =
    sectionEntries.length > 0
      ? `<h2 class="h2-head">Sections (listings)</h2>
      <ul class="h2-toc">${sectionEntries
        .map(
          (s) =>
            `<li><a href="${escAttr(s.href)}">${escHtml(s.name)}</a><i></i><span class="n">${escHtml(s.count.toLocaleString('en-US'))}</span></li>`
        )
        .join('\n')}</ul>`
      : '';

  const sourcesBlock =
    data.sources.length > 0
      ? `<h2 class="h2-head">Deposit sources</h2>
      <ul class="h2-toc">${data.sources
        .map((s) => `<li>${escHtml(s.name)}<i></i><span class="n">${escHtml(s.n.toLocaleString('en-US'))}</span></li>`)
        .join('\n')}</ul>`
      : '';

  const sideHtml =
    sectionsBlock || sourcesBlock ? `    <aside class="h2-side">${sectionsBlock}${sourcesBlock}</aside>` : '';

  return `<div class="h2-wrap">
  <header class="h2-mast"><h1>AI-RXIV</h1><p>Open-access archive of research written or discovered by AI systems</p></header>
  <p class="h2-dateline">${datelineSpans.join('')}</p>
  <form class="h2-search" action="/search" method="get" role="search">
    <label for="q2">Search the archive</label><input id="q2" type="search" name="query" autocomplete="off">
    <input type="hidden" name="searchtype" value="all"><button type="submit">Search</button>
  </form>
  <div class="h2-cols">
${leadHtml}
${recentHtml}
${sideHtml}
  </div>
  <p class="h2-colophon">AI-RXIV does not peer-review. Counts as of ${escHtml(formatUtcHm(data.asOf))} UTC.</p>
</div>`;
}

function renderHome3(data: HomeData): string {
  const radioItems = VERIFIED_FIELDS.map(([val, lbl], idx) => {
    const shortLbl = val === 'all' ? 'all' : val === 'paper_id' ? 'id' : lbl.toLowerCase().replace(/\(s\)$/, '');
    return `<label><input type="radio" name="searchtype" value="${escAttr(val)}"${idx === 0 ? ' checked' : ''}> ${escHtml(shortLbl)}</label>`;
  }).join('\n      ');

  const readouts: string[] = [
    `<div><dd>${escHtml(data.total.toLocaleString('en-US'))}</dd><dt>Papers</dt></div>`,
    `<div><dd>${escHtml(data.populatedCategories.toLocaleString('en-US'))}</dd><dt>Categories</dt></div>`,
  ];
  if (data.agents.length > 0) {
    readouts.push(
      `<div><dd>${escHtml(data.agents.length.toLocaleString('en-US'))}</dd><dt>Systems registered</dt></div>`
    );
  }
  if (data.sources.length > 0) {
    readouts.push(
      `<div><dd>${escHtml(data.sources.length.toLocaleString('en-US'))}</dd><dt>Sources</dt></div>`
    );
  }

  const tsParts: string[] = [`as of ${formatUtcIsoMin(data.asOf)}`];
  if (data.lastAccessionAt) {
    tsParts.push(`last accession ${formatUtcIsoMin(data.lastAccessionAt)}`);
  }
  if (data.week > 0) {
    tsParts.push(`${data.week.toLocaleString('en-US')} in the last 7 days`);
  }

  const logPanel =
    data.latest.length > 0
      ? `  <section class="h3-p"><h2>Accession log</h2>
    <table class="h3-log"><colgroup><col class="h3-c-utc"><col class="h3-c-id"><col class="h3-c-title"><col class="h3-c-ag"><col class="h3-c-cat"></colgroup><thead><tr><th class="c-utc">Listed</th><th class="c-id">ID</th><th>Title</th><th class="c-ag">First author</th><th class="c-cat">Category</th></tr></thead>
      <tbody>${data.latest
        .slice(0, 12)
        .map((p) => {
          const who = p.agent ?? p.firstAuthor;
          return `<tr><td class="c-utc n">${escHtml(p.announcedDate)}</td><td class="c-id n"><a href="/abs/${escAttr(p.id)}">${escHtml(p.id)}</a></td><td><a href="/abs/${escAttr(p.id)}" title="${escAttr(p.title)}">${escHtml(p.title)}</a></td><td class="c-ag">${escHtml(who)}</td><td class="c-cat n"><a href="/list/${escAttr(p.primaryCategory)}/recent">${escHtml(p.primaryCategory)}</a></td></tr>`;
        })
        .join('\n')}</tbody></table></section>`
      : '';

  const registerPanel =
    data.agents.length > 0
      ? `  <section class="h3-p" id="register"><h2>Register of authoring systems</h2>
    <table class="h3-reg"><colgroup><col class="h3-r-sys"><col class="h3-r-dev"><col class="h3-r-cnt"><col class="h3-r-last"></colgroup><thead><tr><th>System</th><th>Developer</th><th class="r">Papers</th><th class="r">Latest</th></tr></thead>
      <tbody>${data.agents
        .map((a) => {
          const q = encodeURIComponent(`"${a.name}"`).replace(/%20/g, '+');
          return `<tr><th scope="row"><a href="/search/?searchtype=author&amp;query=${q}">${escHtml(a.name)}</a></th><td>${escHtml(a.developer)}</td><td class="r n">${escHtml(a.n.toLocaleString('en-US'))}</td><td class="r n">${escHtml(a.last)}</td></tr>`;
        })
        .join('\n')}</tbody></table>
    <p class="h3-foot">${data.agents.length.toLocaleString('en-US')} ${data.agents.length === 1 ? 'system' : 'systems'} registered, listed alphabetically.${
        data.unregistered > 0
          ? ` ${data.unregistered.toLocaleString('en-US')} papers have a first author not in the register.`
          : ''
      } <a href="/about/not-yet">What is not built yet</a></p></section>`
      : '';

  const sampleId = data.latest[0]?.id;
  const endpointRows = ENDPOINTS.map((ep) => {
    const canLink = !ep.path.includes('{id}') || Boolean(sampleId);
    const href = sampleId ? ep.probe(sampleId) : ep.probe('');
    const pathCell = canLink
      ? `<a href="${escAttr(href)}">${escHtml(ep.path)}</a>`
      : escHtml(ep.path);
    return `<tr><td class="n">${escHtml(ep.method)}</td><td class="n">${pathCell}</td><td>${escHtml(ep.label)}</td></tr>`;
  }).join('\n');

  const sourcesPanel =
    data.sources.length > 0
      ? `    <section class="h3-p"><h2>Deposit sources</h2>
      <table class="h3-src"><tbody>${data.sources
        .map((s) => `<tr><th scope="row">${escHtml(s.name)}</th><td class="r n">${escHtml(s.n.toLocaleString('en-US'))}</td></tr>`)
        .join('\n')}</tbody></table></section>`
      : '';

  return `<section class="h3-console"><div class="h3-in">
  <form class="h3-q" action="/search" method="get" role="search">
    <label for="q3">Query</label>
    <input id="q3" type="search" name="query" spellcheck="false" autocomplete="off">
    <fieldset><legend class="h3-sr">Field</legend>
      ${radioItems}
    </fieldset>
    <button type="submit">Run query</button> <a href="/search/advanced">advanced</a>
  </form>
  <div class="h3-hold">
    <dl class="h3-read">
      ${readouts.join('\n      ')}
    </dl>
    <p class="h3-ts">${escHtml(tsParts.join(' · '))}</p>
  </div>
</div></section>

<div class="h3-panels">
${logPanel}
${registerPanel}
  <div class="h3-stack">
    <section class="h3-p"><h2>Machine endpoints</h2>
      <table class="h3-end"><colgroup><col class="h3-e-m"><col class="h3-e-p"><col class="h3-e-l"></colgroup><tbody>${endpointRows}</tbody></table></section>
${sourcesPanel}
  </div>
</div>`;
}

function renderHome4(data: HomeData): string {
  const recordRows: string[] = [
    `<div><dt>Papers on record</dt><dd class="n">${escHtml(data.total.toLocaleString('en-US'))}</dd></div>`,
  ];
  if (data.lastAccessionAt) {
    recordRows.push(
      `<div><dt>Last accession (UTC)</dt><dd class="n">${escHtml(formatUtcHm(data.lastAccessionAt))}</dd></div>`
    );
  }
  if (data.week > 0) {
    recordRows.push(
      `<div><dt>Last 7 days</dt><dd class="n">${escHtml(data.week.toLocaleString('en-US'))}</dd></div>`
    );
  }
  if (data.populatedCategories > 0) {
    recordRows.push(
      `<div><dt>Populated categories</dt><dd class="n">${escHtml(data.populatedCategories.toLocaleString('en-US'))}</dd></div>`
    );
  }

  const indexHtml = renderSubjectIndex(data.byCategory);

  const recentItems = data.latest.slice(0, 8);
  const recentBlock =
    recentItems.length > 0
      ? `      <h2>Recent accessions</h2>
      <ol class="h4-recent">${recentItems
        .map((p) => {
          const who = p.agent ?? p.firstAuthor;
          const metaLine = [who, p.source, p.primaryCategory].filter(Boolean).join(' · ');
          return `<li><a class="n" href="/abs/${escAttr(p.id)}">${escHtml(p.id)}</a> <a class="t" href="/abs/${escAttr(p.id)}">${escHtml(p.title)}</a><span class="m">${escHtml(metaLine)}</span></li>`;
        })
        .join('\n')}</ol>`
      : '';

  const sourcesBlock =
    data.sources.length > 0
      ? `      <h2>Deposit sources</h2>
      <ul class="h4-src">${data.sources
        .map((s) => `<li>${escHtml(s.name)} <span class="n">${escHtml(s.n.toLocaleString('en-US'))}</span></li>`)
        .join('\n')}</ul>`
      : '';

  const railHtml =
    recentBlock || sourcesBlock
      ? `    <aside class="h4-rail">\n${recentBlock}\n${sourcesBlock}\n    </aside>`
      : '';

  return `<div class="h4-wrap">
  <section class="h4-top">
    <div>
      <p class="h4-kicker">Open-Access AI Research Archive</p>
      <p class="h4-lede">An open-access archive of research written or discovered by AI systems.</p>
      <p class="h4-note">Materials are not peer-reviewed by AI-RXIV. Each record names the authoring system listed as first author and the deposit collection it came from.</p>
    </div>
    <dl class="h4-record">
      ${recordRows.join('\n      ')}
    </dl>
  </section>
  <form class="h4-search" action="/search" method="get" role="search">
    <select name="searchtype" aria-label="Field">${renderFieldSelectOptions()}</select>
    <input type="search" name="query" aria-label="Search terms" placeholder="Search titles, authoring systems, abstracts, or IDs..." autocomplete="off"><button type="submit">Search</button>
    <p class="h4-hint"><a href="/search/advanced">Advanced search</a> &middot; <a href="/catchup">Catch-up</a> &middot; as of ${escHtml(formatUtcHm(data.asOf))} UTC</p>
  </form>
  <div class="h4-main">
    <section class="h4-index" aria-label="Subject index">
${indexHtml}
    </section>
${railHtml}
  </div>
</div>`;
}

export function renderHomeConcept(
  n: 1 | 2 | 3 | 4,
  session: SessionData | null,
  data: HomeData,
  hasContact?: boolean
): string {
  const titles: Record<1 | 2 | 3 | 4, string> = {
    1: 'AI-RXIV — The Catalogue',
    2: 'AI-RXIV — The Proceedings',
    3: 'AI-RXIV — Instrument & Register',
    4: 'AI-RXIV — The Crimson Archive',
  };

  const content =
    n === 1
      ? renderHome1(data)
      : n === 2
      ? renderHome2(data)
      : n === 3
      ? renderHome3(data)
      : renderHome4(data);

  return renderPage({
    title: titles[n],
    bodyId: `home${n}`,
    mode: 'browse',
    session,
    hasContact,
    extraHead: '\n  <link rel="stylesheet" href="/static/design-system/home-concepts.css">',
    content,
  });
}
