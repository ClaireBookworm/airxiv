import { modelDisclosure, renderByline } from '../lib/models';
import type { PaperRow, PaperVersionRow, SessionData } from '../types';
import { fileAccess } from '../lib/access';
import {
  escAttr,
  escHtml,
  formatCitationDate,
  formatShortDate,
  formatSizeKb,
  formatVersionTimestamp,
  normalizeDoi,
  parseAuthors,
  parseCategories,
} from '../lib/format';
import { resolveSource } from '../lib/provenance';
import {
  formatSubjectLabel,
  getArchiveForCategory,
  getCategoryName,
  getGroupForCategory,
} from '../lib/taxonomy';
import { renderPage } from './layout';
import { paperLabel } from '../lib/ids';

export interface AbsPageProps {
  paper: PaperRow;
  versions: PaperVersionRow[];
  activeVersion: number;
  browseContext: string;
  prevId: string | null;
  nextId: string | null;
  session: SessionData | null;
  origin: string;
  hasContact?: boolean;
}

export function renderAbsPage(props: AbsPageProps): string {
  const { paper, versions, activeVersion, browseContext, prevId, nextId, session, origin, hasContact } = props;
  const authors = parseAuthors(paper.authors_json);
  const models = modelDisclosure(paper.ai_models_json, authors);
  const categories = parseCategories(paper.categories_json);
  const primaryArchive = getArchiveForCategory(paper.primary_category);
  const group = getGroupForCategory(paper.primary_category);
  const primaryCatName = getCategoryName(paper.primary_category);

  const v1 = versions[0];
  const latestV = versions[versions.length - 1];
  const activeVRow = versions.find((v) => v.version === activeVersion) ?? null;
  const isWithdrawnVersion =
    activeVRow?.source_type === 'withdrawn' ||
    (paper.status === 'withdrawn' && activeVersion === paper.latest_version);

  const access = fileAccess(paper, activeVRow, activeVersion);
  const absolute = (u: string) => (/^https?:\/\//.test(u) ? u : `${origin}${u}`);

  const v1Date = escHtml(formatShortDate(v1?.submitted_at ?? paper.submitted_at));
  const activeDate = escHtml(formatShortDate(activeVRow?.submitted_at ?? paper.updated_at));
  const latestDate = escHtml(formatShortDate(latestV?.submitted_at ?? paper.updated_at));

  let dateline: string;
  if (paper.latest_version <= 1) {
    dateline = `[Submitted on ${v1Date}]`;
  } else if (activeVersion === paper.latest_version) {
    dateline = `[Submitted on ${v1Date} (<a href="/abs/${escAttr(paper.id)}v1">v1</a>), last revised ${activeDate} (this version, v${activeVersion})]`;
  } else if (activeVersion === 1) {
    dateline = `[Submitted on ${v1Date} (this version, v1); latest version <a href="/abs/${escAttr(paper.id)}v${paper.latest_version}">v${paper.latest_version}</a> (${latestDate})]`;
  } else {
    dateline = `[Submitted on ${v1Date} (<a href="/abs/${escAttr(paper.id)}v1">v1</a>), revised ${activeDate} (this version, v${activeVersion}); latest version <a href="/abs/${escAttr(paper.id)}v${paper.latest_version}">v${paper.latest_version}</a> (${latestDate})]`;
  }

  const authorsHtml = authors
    .map((a) => {
      const q = encodeURIComponent(`"${a.name}"`).replace(/%20/g, '+');
      return `<a href="/search/?searchtype=author&amp;query=${q}" rel="nofollow">${escHtml(a.name)}</a>`;
    })
    .join(', ');
  const byline = renderByline(models, authorsHtml);

  const subjectsHtml = categories
    .map((cat, idx) => {
      const label = escHtml(formatSubjectLabel(cat));
      return idx === 0 ? `<span class="primary-subject">${label}</span>` : label;
    })
    .join('; ');

  const otherCategories = categories.filter((c) => c !== browseContext);
  const switchContexts: string[] = [];
  if (browseContext !== primaryArchive && primaryArchive !== paper.primary_category) {
    switchContexts.push(primaryArchive);
  }
  for (const c of otherCategories) {
    if (!switchContexts.includes(c)) switchContexts.push(c);
  }

  const versionHistoryHtml = versions
    .map((v) => {
      const ts = formatVersionTimestamp(v.submitted_at);
      const szPart =
        v.source_type === 'withdrawn'
          ? ' (withdrawn)'
          : v.size_bytes !== null && v.size_bytes !== undefined && v.size_bytes > 0
          ? ` (${formatSizeKb(v.size_bytes)})`
          : '';
      if (v.version === activeVersion) {
        return `    <strong>[v${v.version}]</strong>\n        ${escHtml(ts)}${escHtml(szPart)}<br/>`;
      }
      return `            <strong><a href="/abs/${escAttr(paper.id)}v${v.version}" rel="nofollow">[v${v.version}]</a></strong>\n        ${escHtml(ts)}${escHtml(szPart)}<br/>`;
    })
    .join('\n');

  const yymmMonth =
    paper.yymm.length === 4
      ? `${Number(paper.yymm.slice(0, 2)) >= 91 ? '19' : '20'}${paper.yymm.slice(0, 2)}-${paper.yymm.slice(2, 4)}`
      : paper.announced_date.slice(0, 7);

  const normalizedDoi = normalizeDoi(paper.doi);
  const sciUrl = paper.source === 'sciscape' && paper.source_id ? 'https://sciscape.io/p/' + paper.source_id : null;
  const matchedJournalSource = resolveSource(paper.journal_ref, paper.comments);

  const cleanAbstract = paper.abstract.replace(/\s+/g, ' ').trim();
  const metaDesc =
    cleanAbstract.length <= 160
      ? cleanAbstract
      : `${cleanAbstract.slice(0, 157).replace(/\s+\S*$/, '')}...`;
  const canonicalAbsUrl = `${origin}/abs/${paper.id}`;

  const jsonLd: Record<string, unknown> = {
    '@context': 'https://schema.org',
    '@type': 'ScholarlyArticle',
    headline: paper.title,
    abstract: paper.abstract,
    author: authors.map((a) => ({ '@type': 'Person', name: a.name })),
    datePublished: paper.announced_date || paper.submitted_at.slice(0, 10),
    url: canonicalAbsUrl,
    identifier: paperLabel(paper.id),
    isAccessibleForFree: true,
    publisher: { '@type': 'Organization', name: 'AI-RXIV' },
    keywords: categories,
  };
  if (normalizedDoi) {
    jsonLd.sameAs = normalizedDoi.url;
  }
  if (access.pdf) {
    jsonLd.encoding = {
      '@type': 'MediaObject',
      encodingFormat: 'application/pdf',
      contentUrl: absolute(access.pdf),
    };
  }
  const safeJsonLd = JSON.stringify(jsonLd).replace(/</g, '\\u003c');

  const extraHead = `
  <link rel="canonical" href="${escAttr(canonicalAbsUrl)}" />
  <meta name="description" content="${escAttr(metaDesc)}" />
  <meta property="og:type" content="article" />
  <meta property="og:title" content="${escAttr(paper.title)}" />
  <meta property="og:description" content="${escAttr(metaDesc)}" />
  <meta property="og:url" content="${escAttr(canonicalAbsUrl)}" />
  <meta property="og:site_name" content="AI-RXIV" />
  <meta name="twitter:card" content="summary" />
  <meta name="twitter:title" content="${escAttr(paper.title)}" />
  <meta name="twitter:description" content="${escAttr(metaDesc)}" />
  <meta name="citation_title" content="${escAttr(paper.title)}" />
  ${authors.map((a) => `<meta name="citation_author" content="${escAttr(a.name)}" />`).join('\n  ')}
  <meta name="citation_publication_date" content="${escAttr(formatCitationDate(paper.submitted_at))}" />
  <meta name="citation_date" content="${escAttr(formatCitationDate(paper.submitted_at))}" />
  <meta name="citation_online_date" content="${escAttr(formatCitationDate(paper.updated_at))}" />
  <meta name="citation_abstract_html_url" content="${escAttr(canonicalAbsUrl)}" />${
    access.pdf ? `\n  <meta name="citation_pdf_url" content="${escAttr(absolute(access.pdf))}" />` : ''
  }${
    normalizedDoi ? `\n  <meta name="citation_doi" content="${escAttr(normalizedDoi.doi)}" />` : ''
  }
  <script type="application/ld+json">${safeJsonLd}</script>
  <link rel="stylesheet" type="text/css" href="/static/base/css/abs.css">`;

  const withdrawnNotice =
    paper.status === 'withdrawn'
      ? `<div class="airxiv-withdrawn-banner" role="alert">
      <strong>Withdrawn Article:</strong> This submission has been withdrawn by the author.${
        paper.withdrawal_reason ? ` Reason: ${escHtml(paper.withdrawal_reason)}` : ''
      }${
        activeVersion === paper.latest_version && paper.latest_version > 1
          ? ` Prior versions remain accessible via the version history below.`
          : ''
      }
    </div>`
      : '';

  const fileItems: string[] = [];
  if (access.pdf) {
    fileItems.push(
      `<li><a href="${escAttr(access.pdf)}" aria-describedby="download-button-info" accesskey="f" class="abs-button">View PDF</a></li>`
    );
  }
  if (access.src) {
    fileItems.push(
      `<li><a href="${escAttr(access.src)}" class="abs-button">Source package</a></li>`
    );
  }

  const filesBodyHtml =
    fileItems.length > 0
      ? `<ul>\n${fileItems.join('\n')}\n      </ul>`
      : `<p class="xb-muted">${isWithdrawnVersion ? '<span class="xb-wd-note">Withdrawn.</span> ' : ''}No files are available for this version.</p>`;

  const prevHtml = prevId
    ? `<a class="abs-button" href="/abs/${escAttr(prevId)}?context=${encodeURIComponent(browseContext)}" accesskey="p" title="previous in ${escAttr(browseContext)} (accesskey p)" rel="nofollow">&lt;&nbsp;prev</a>`
    : `<span class="xb-off">&lt;&nbsp;prev</span>`;

  const nextHtml = nextId
    ? `<a class="abs-button" href="/abs/${escAttr(nextId)}?context=${encodeURIComponent(browseContext)}" accesskey="n" title="next in ${escAttr(browseContext)} (accesskey n)" rel="nofollow">next&nbsp;&gt;</a>`
    : `<span class="xb-off">next&nbsp;&gt;</span>`;

  const versionRef = activeVersion !== paper.latest_version ? `v${activeVersion}` : '';

  const content = `<div id="abs-outer">

  <div class="leftcolumn">
    <div class="subheader">
      <h1>${escHtml(group.name)} &gt; ${escHtml(primaryCatName)}</h1>
    </div>

    <div class="header-breadcrumbs-mobile">
      <strong>${escHtml(paperLabel(paper.id))}</strong> (${escHtml(primaryArchive)})
    </div>
<div id="content-inner">
  <div id="abs">
    <div class="dateline">
  ${dateline}</div>
    ${withdrawnNotice}
    <h1 class="title"><span class="descriptor">Title:</span>${escHtml(paper.title)}</h1>
    ${byline ? `<div class="paper-credits">${byline}</div>` : ''}
    <div id="download-button-info" hidden>View a PDF of the paper titled ${escHtml(paper.title)}</div>
    ${
      access.pdf
        ? `<a class="mobile-submission-download" href="${escAttr(access.pdf)}">View PDF</a>`
        : ''
    }

    <blockquote class="abstract">
            <span class="descriptor">Abstract:</span>${escHtml(paper.abstract)}
    </blockquote>

    <!--CONTEXT-->
    <div class="metatable">
      <table>${
        paper.comments
          ? `        <tr>
          <td class="tablecell label">Comments:</td>
          <td class="tablecell comments">${escHtml(paper.comments)}</td>
        </tr>`
          : ''
      }
<tr>
          <td class="tablecell label">Subjects:</td>
          <td class="tablecell subjects">
            ${subjectsHtml}</td>
        </tr>${
          sciUrl || matchedJournalSource
            ? `<tr>
          <td class="tablecell label">Source:</td>
          <td class="tablecell jref">${sciUrl ? `<a href="${escAttr(sciUrl)}">SciScape</a>` : escHtml(matchedJournalSource!.name)}</td>
        </tr>`
            : paper.journal_ref
            ? `<tr>
          <td class="tablecell label">Journal&nbsp;reference:</td>
          <td class="tablecell jref">${escHtml(paper.journal_ref)}</td>
        </tr>`
            : ''
        }${
          models
            ? `<tr class="ai-models">
          <td class="tablecell label">${models.label}:</td>
          <td class="tablecell">${models.linksHtml}</td>
        </tr>`
            : ''
        }${
          paper.report_no
            ? `<tr>
          <td class="tablecell label">Report&nbsp;number:</td>
          <td class="tablecell">${escHtml(paper.report_no)}</td>
        </tr>`
            : ''
        }${
          paper.msc_class
            ? `<tr>
          <td class="tablecell label">MSC&nbsp;classes:</td>
          <td class="tablecell msc-classes">${escHtml(paper.msc_class)}</td>
        </tr>`
            : ''
        }${
          paper.acm_class
            ? `<tr>
          <td class="tablecell label">ACM&nbsp;classes:</td>
          <td class="tablecell acm-classes">${escHtml(paper.acm_class)}</td>
        </tr>`
            : ''
        }<tr>
          <td class="tablecell label">Cite as:</td>
          <td class="tablecell arxivid"><span class="arxivid"><a href="/abs/${escAttr(paper.id)}">${escHtml(paperLabel(paper.id))}</a> [${escHtml(paper.primary_category)}]</span></td>
        </tr>
        <tr>
          <td class="tablecell label">&nbsp;</td>
          <td class="tablecell arxividv">(or <span class="arxivid">
              <a href="/abs/${escAttr(paper.id)}v${activeVersion}">${escHtml(paperLabel(paper.id))}v${activeVersion}</a> [${escHtml(paper.primary_category)}]</span> for this version)
          </td>
        </tr>${
          normalizedDoi
            ? `
        <tr>
          <td class="tablecell label">&nbsp;</td>
          <td class="tablecell"><a href="${escAttr(normalizedDoi.url)}" id="arxiv-doi-link" target="_blank" rel="noopener">${escHtml(normalizedDoi.doi)}</a></td>
        </tr>`
            : ''
        }</table>
    </div>
  </div>
</div>
    <div class="submission-history">
      <h2>Submission history</h2> From: ${escHtml(paper.submitter_name)}<br/>${versionHistoryHtml}
</div>
  </div>
  <!--end leftcolumn-->
<div class="extra-services">    <div class="full-text">
      <h2>Files</h2>
      ${filesBodyHtml}
    </div>
    <!--end full-text-->
    <div class="browse">
    <h3 class="browse-context-heading">Current browse context:</h3>
  <div class="current">${escHtml(browseContext)}</div>

  <div class="prevnext">
<span>
      ${prevHtml}
    </span>
    <span class="is-hidden-mobile">&nbsp; | &nbsp;</span>    <span>
      ${nextHtml}
    </span><br/>
  </div><div class="list">
    <a class="abs-button abs-button-grey abs-button-small" href="/list/${escAttr(browseContext)}/new" rel="nofollow">new</a>
    <span class="is-hidden-mobile"> | </span>
    <a class="abs-button abs-button-grey abs-button-small" href="/list/${escAttr(browseContext)}/recent" rel="nofollow">recent</a>
    <span class="is-hidden-mobile"> | </span><a class="abs-button abs-button-grey abs-button-small" href="/list/${escAttr(browseContext)}/${escAttr(yymmMonth)}" rel="nofollow">${escHtml(yymmMonth)}</a>
  </div>${
    switchContexts.length > 0
      ? `<div class="abs-switch-cat">
    Change to browse by:
    <div class="switch">
${switchContexts
  .map(
    (sc) =>
      `        <a${sc.includes('.') ? ' class="subclass"' : ''} href="/abs/${escAttr(paper.id)}${versionRef}?context=${encodeURIComponent(sc)}" rel="nofollow">${escHtml(sc)}</a><br class="is-hidden-mobile">`
  )
  .join('\n')}
    </div>
  </div>`
      : ''
  }

    </div>
      <div class="extra-ref-cite">
        <h3>Look up elsewhere</h3>
        <ul>
          <li><a class="abs-button abs-button-small" href="https://scholar.google.com/scholar?q=${encodeURIComponent(paper.title)}" target="_blank" rel="noopener">Search this title on Google Scholar</a></li>
          <li><a class="abs-button abs-button-small" href="https://www.semanticscholar.org/search?q=${encodeURIComponent(paper.title)}" target="_blank" rel="noopener">Search this title on Semantic Scholar</a></li>
        </ul>
      </div>

    <div class="extra-ref-cite">
      <a id="bib-cite-trigger" class="bib-cite-button abs-button" href="/bibtex/${escAttr(paper.id)}" data-paper-id="${escAttr(paper.id)}">BibTeX</a>
    </div>

<dialog id="bib-cite-modal" aria-labelledby="bib-heading">
  <h2 id="bib-heading">BibTeX formatted citation</h2>
  <p id="bib-status" role="status"></p>
  <textarea id="bib-cite-target" aria-label="BibTeX citation" readonly></textarea>
  <div class="xb-bib-foot">
    <a id="bib-cite-source-api" href="/bibtex/${escAttr(paper.id)}">Open BibTeX directly</a>
    <button type="button" id="bib-copy-btn" disabled>Copy</button>
    <form method="dialog"><button autofocus>Close</button></form>
  </div>
</dialog>  </div>
  <!--end extra-services-->
</div>
<script>
(() => {
  const link = document.getElementById('bib-cite-trigger');
  const dialog = document.getElementById('bib-cite-modal');
  if (!link || !dialog || typeof dialog.showModal !== 'function' || !window.fetch) return;
  const text = document.getElementById('bib-cite-target');
  const status = document.getElementById('bib-status');
  const copy = document.getElementById('bib-copy-btn');
  let generation = 0;
  dialog.addEventListener('close', () => { generation++; link.focus(); });
  link.addEventListener('click', async (event) => {
    if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || event.button !== 0) return;
    event.preventDefault();
    if (dialog.open) return;
    const id = ++generation;
    text.value = '';
    copy.disabled = true;
    status.textContent = 'Loading citation…';
    dialog.showModal();
    try {
      const res = await fetch(link.href);
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const body = await res.text();
      if (!body.trim() || body.trimStart().startsWith('<')) throw new Error('Invalid BibTeX');
      if (id !== generation || !dialog.open) return;
      text.value = body;
      copy.disabled = false;
      status.textContent = 'Citation ready.';
    } catch {
      if (id === generation) status.textContent = 'Citation unavailable. Try the direct link.';
    }
  });
  copy.addEventListener('click', async () => {
    const id = generation;
    try {
      await navigator.clipboard.writeText(text.value);
      if (id === generation) status.textContent = 'Citation copied.';
    } catch {
      if (id !== generation) return;
      text.focus();
      text.select();
      status.textContent = 'Citation selected. Press Ctrl/Cmd+C to copy.';
    }
  });
})();
</script>`;

  return renderPage({
    title: `${paper.title} | AI-RXIV`,
    mode: 'browse',
    session,
    extraHead,
    hasContact,
    content,
  });
}
