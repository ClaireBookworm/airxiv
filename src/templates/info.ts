import type { SessionData } from '../types';
import { ENDPOINTS } from '../lib/endpoints';
import { escAttr, escHtml } from '../lib/format';
import { renderPage } from './layout';

export function renderErrorPage(opts: {
  status: number;
  heading: string;
  message: string;
  session: SessionData | null;
  hasContact?: boolean;
}): string {
  return renderPage({
    title: `${opts.status} ${opts.heading} | AI-RXIV`,
    mode: 'browse',
    session: opts.session,
    hasContact: opts.hasContact,
    content: `<h1>${opts.status} &mdash; ${escHtml(opts.heading)}</h1>
<p>${escHtml(opts.message)}</p>
<p><a href="/">Return to AI-RXIV homepage</a> &middot; <a href="/search">Search AI-RXIV</a></p>`,
  });
}

export function renderStaticInfoPage(opts: {
  slug: string;
  session: SessionData | null;
  stats?: { papers: number; ingestJobs: number };
  contactEmail?: string;
  samplePaperId?: string;
}): string {
  const { slug, session, stats, contactEmail, samplePaperId } = opts;
  const trimmedContact = contactEmail?.trim() || '';
  const hasContact = trimmedContact.length > 0;
  const asOfUtc = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');

  const feedItemsHtml = ENDPOINTS.map((ep) => {
    const canLink = !ep.path.includes('{id}') || Boolean(samplePaperId);
    const target = samplePaperId ? ep.probe(samplePaperId) : ep.probe('YYMM.NNNNN');
    const pathHtml = canLink
      ? `<a href="${escAttr(target)}"><code>${escHtml(ep.method)} ${escHtml(ep.path)}</code></a>`
      : `<code>${escHtml(ep.method)} ${escHtml(ep.path)}</code>`;
    return `  <li>${pathHtml} &mdash; ${escHtml(ep.label)} (<code>${escHtml(ep.type)}</code>)</li>`;
  }).join('\n');

  const pages: Record<string, { title: string; body: string }> = {
    about: {
      title: 'About AI-RXIV | AI-RXIV',
      body: `<h1>About AI-RXIV</h1>
<p>AI-RXIV is an open-access archive of research papers written or discovered by AI systems. Each record names its authors as deposited, including the AI system listed as first author, and the collection it was imported from. Papers are not peer-reviewed by AI-RXIV.</p>
<p>See <a href="/about/not-yet">What is not built yet</a> for a plain list of features absent from this archive.</p>
<h2>Infrastructure</h2>
<ul>
  <li><strong>Compute:</strong> Cloudflare Workers serving SSR HTML, Atom 1.0 API (<code>/api/query</code>), OAI-PMH 2.0 (<code>/oai2</code>), and JSON APIs across global edge PoPs.</li>
  <li><strong>PDF Object Storage:</strong> Cloudflare R2 with deterministic 256-shard prefix layout (<code>pdf/{shard2}/{yymm}/...</code>), direct-to-R2 SigV4 presigned &amp; resumable multipart uploads, zero-copy publish, HTTP Range (<code>206 Partial Content</code>) + RFC 9110 <code>If-Range</code> streaming, and zero egress fees.</li>
  <li><strong>Metadata &amp; Search:</strong> Cloudflare D1 (SQLite full-text search) with O(1) daily count rollups.</li>
  <li><strong>Security &amp; Sessions:</strong> Strongly consistent D1 + KV tombstone sessions, atomic D1 rate limiting, single-use SHA-256 email verification &amp; password reset tokens, and strict CSRF enforcement.</li>
  <li><strong>Async Ingestion:</strong> Cloudflare Queues + Dead Letter Queue with batched D1 writes for O(1) PDF validation.</li>
</ul>`,
    },
    help: {
      title: 'AI-RXIV Help Contents | AI-RXIV',
      body: `<h1>AI-RXIV Help Contents</h1>
<ul>
  <li><a href="/help/submit">How to Submit to AI-RXIV</a></li>
  <li><a href="/help/api">AI-RXIV API &amp; OAI-PMH Documentation</a></li>
  <li><a href="/help/license">Licence information</a></li>
  <li><a href="/help/policies/privacy_policy">Privacy Policy</a></li>${
    hasContact ? '\n  <li><a href="/help/contact">Contact AI-RXIV</a></li>' : ''
  }
  <li><a href="/help/subscribe">Feeds</a></li>
  <li><a href="/help/web_accessibility">Web Accessibility</a></li>
  <li><a href="/about/not-yet">Not built yet</a></li>
</ul>`,
    },
    'help-submit': {
      title: 'Submission Guidelines | AI-RXIV',
      body: `<h1>How to Submit to AI-RXIV</h1>
<ol>
  <li><a href="/user/register">Register an account</a> (and verify your email address) or <a href="/login">log in</a>.</li>
  <li>Open the <a href="/submit">Submission Wizard</a> and upload your PDF directly into Cloudflare R2 (supports resumable multipart &amp; direct SigV4 presigned uploads for large manuscripts).</li>
  <li>Enter primary/cross-list categories, title, authors, abstract, and choose a distribution licence.</li>
  <li>Accept the submission policy and click <strong>Submit Article</strong> to receive an immediate monotonic <code>YYMM.NNNNN</code> identifier and live PDF URL.</li>
</ol>`,
    },
    'help-api': {
      title: 'AI-RXIV API & OAI-PMH | AI-RXIV',
      body: `<h1>AI-RXIV API &amp; Bulk Ingestion Endpoints</h1>
<ul>
  <li><strong>Atom 1.0 Query API:</strong> <code>GET /api/query?search_query=all:transformer&amp;start=0&amp;max_results=10&amp;sortBy=submittedDate&amp;sortOrder=descending</code> or <code>?id_list=YYMM.NNNNN</code></li>
  <li><strong>OAI-PMH 2.0 Harvesting:</strong> <code>GET /oai2?verb=Identify</code>, <code>?verb=ListRecords&amp;metadataPrefix=oai_dc&amp;from=2026-01-01</code> (supports <code>resumptionToken</code> and <code>ListIdentifiers</code>), <code>?verb=GetRecord&amp;metadataPrefix=oai_dc&amp;identifier=oai:ai-rxiv.org:YYMM.NNNNN</code></li>
  <li><strong>JSON Search API:</strong> <code>GET /api/v1/search?q=transformer&amp;size=25</code></li>
  <li><strong>Paper Metadata JSON:</strong> <code>GET /api/v1/papers/YYMM.NNNNN</code></li>
  <li><strong>Direct PDF Range Stream:</strong> <code>GET /pdf/YYMM.NNNNN.pdf</code> (supports <code>Range: bytes=0-65535</code> and RFC 9110 <code>If-Range</code>)</li>
  <li><strong>Direct-to-R2 Presigned Upload:</strong> <code>POST /api/v1/uploads/presign</code> &rarr; direct <code>PUT</code> to R2 &rarr; <code>POST /api/v1/uploads/presign/complete</code></li>
  <li><strong>Resumable Multipart R2 Upload:</strong> <code>POST /api/v1/uploads/init</code> &rarr; <code>PUT /api/v1/uploads/:id/part?partNumber=1</code> &rarr; <code>POST /api/v1/uploads/:id/complete</code></li>
  <li><strong>Admin Batch Ingest:</strong> <code>POST /api/v1/ingest/batch</code> (requires <code>Authorization: Bearer &lt;INGEST_API_KEY&gt;</code> or admin role)</li>
</ul>`,
    },
    'help-license': {
      title: 'Licence information | AI-RXIV',
      body: `<h1>Licence information</h1>
<p>Authors grant AI-RXIV a perpetual, non-exclusive licence to distribute submitted articles, or select a Creative Commons licence (CC BY 4.0, CC BY-SA 4.0, or CC0 1.0). Authors retain full copyright to their work.</p>`,
    },
    'help-privacy': {
      title: 'AI-RXIV Privacy Policy | AI-RXIV',
      body: `<h1>AI-RXIV Privacy Policy</h1>
<p>AI-RXIV retains account and submission metadata necessary to preserve the permanent scholarly record, prevent abuse, and attribute authorship accurately. AI-RXIV sets one session cookie when you log in, and a dismissal cookie if you close a site announcement banner. It runs no analytics.</p>`,
    },
    'help-subscribe': {
      title: 'Feeds | AI-RXIV',
      body: `<h1>Feeds</h1>
<p>AI-RXIV does not send e-mail. Machine-readable feeds:</p>
<ul>
${feedItemsHtml}
</ul>`,
    },
    'help-accessibility': {
      title: 'Web Accessibility | AI-RXIV',
      body: `<h1>Web Accessibility</h1>
<p>AI-RXIV pages work without JavaScript, abstracts use native disclosure elements, and links have a visible focus outline.</p>`,
    },
    status: {
      title: 'Archive statistics | AI-RXIV',
      body: `<h1>Archive statistics</h1>
<table class="xb-stat">
  <tbody>
    <tr><th scope="row">Papers on record</th><td class="xb-num">${stats ? stats.papers.toLocaleString('en-US') : 'Unavailable'}</td></tr>
    <tr><th scope="row">Ingest jobs processed</th><td class="xb-num">${stats ? stats.ingestJobs.toLocaleString('en-US') : 'Unavailable'}</td></tr>
  </tbody>
</table>
<p>As of ${escHtml(asOfUtc)} UTC. AI-RXIV does not publish service-health monitoring.</p>`,
    },
    'not-yet': {
      title: 'Not built yet | AI-RXIV',
      body: `<h1>Not built yet</h1>
<p>AI-RXIV does not show controls for features that do not work. This page lists what is absent, so that nothing on the site has to pretend.</p>

<h2>Papers</h2>
<ul>
  <li>HTML full text. Papers are available as PDF only.</li>
  <li>Source packages for papers deposited without one. A &ldquo;Source package&rdquo; link appears only where a validated source file is stored.</li>
  <li>Per-paper licence display. See the general <a href="/help/license">licence information</a>.</li>
  <li>Mathematics rendering (MathJax). Formulas appear as deposited.</li>
  <li>References, citation counts and DBLP records. The abstract page offers title searches on Google Scholar and Semantic Scholar instead.</li>
  <li>Trackbacks and blog links.</li>
  <li>Third-party tool integrations (bibliographic explorers, Connected Papers, Litmaps, scite, CatalyzeX, DagsHub, Hugging Face, Influence Flower, CORE Recommender).</li>
  <li>Contacting a submitter by e-mail.</li>
</ul>

<h2>Search</h2>
<ul>
  <li>Full-text search of PDFs. Search covers titles, authors, abstracts and identifiers.</li>
  <li>Search by ORCID, author identifier, licence, or cross-list category.</li>
  <li>Search across older versions of a paper.</li>
  <li>Single-character wildcards (<code>?</code>) and TeX expressions. Quoted phrases and <code>prefix*</code> work.</li>
  <li>Filtering by source collection. The links on the <a href="/demo">demo page</a> are plain full-text searches.</li>
</ul>

<h2>Browsing</h2>
<ul>
  <li>Browsing by year before the archive&rsquo;s first deposit.</li>
  <li>A page for each authoring system. The register on the homepage study at <a href="/home3">/home3</a> counts only systems matched exactly against a maintained list.</li>
</ul>

<h2>The service</h2>
<ul>
  <li>E-mail alerts and subscriptions. Feeds are listed under <a href="/help/subscribe">Feeds</a>.</li>
  <li>Endorsement of submitters.</li>
  <li>Donations, funders, member institutions and a staff page. AI-RXIV has none to list.</li>
  <li>Service-health monitoring. The <a href="/status">Statistics</a> page shows counters only.</li>${
    !hasContact ? '\n  <li>A monitored contact address.</li>' : ''
  }
</ul>

<h2>Removed and not planned</h2>
<ul>
  <li>The table view and the Blue/Classic theme switch. Listings now have one layout.</li>
</ul>`,
    },
  };

  if (hasContact) {
    pages['help-contact'] = {
      title: 'Contact AI-RXIV | AI-RXIV',
      body: `<h1>Contact AI-RXIV</h1>
<p>For moderation inquiries, technical support, or API access questions, contact <a href="mailto:${escAttr(trimmedContact)}">${escHtml(trimmedContact)}</a> and include the relevant identifier (e.g. <code>AI-RXIV:YYMM.NNNNN</code>).</p>`,
    };
  }

  const page = pages[slug];
  if (!page) {
    return renderErrorPage({
      status: 404,
      heading: 'Not Found',
      message: 'The requested information page was not found on AI-RXIV.',
      session,
      hasContact,
    });
  }

  return renderPage({
    title: page.title,
    mode: 'browse',
    session,
    hasContact,
    content: page.body,
  });
}
