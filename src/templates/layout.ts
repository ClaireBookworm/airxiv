import type { SessionData } from '../types';
import { escAttr, escHtml } from '../lib/format';

export interface LayoutOptions {
  title: string;
  bodyId?: string;
  mode: 'browse' | 'base';
  session: SessionData | null;
  extraHead?: string;
  hasContact?: boolean;
  skipTarget?: string;
  content: string;
}

const DEMO_PAGES: Array<{ id: string; path: string; label: string }> = [
  { id: 'front', path: '/', label: 'Home' },
  { id: 'classic', path: '/classic', label: '/classic (2024)' },
  { id: 'home1', path: '/home1', label: '/home1' },
  { id: 'home2', path: '/home2', label: '/home2' },
  { id: 'home3', path: '/home3', label: '/home3' },
  { id: 'home4', path: '/home4', label: '/home4 (Red)' },
];

const THEME_AND_PALETTE_BOOTSTRAP = `<script>document.documentElement.classList.add('js');(function(){try{var sp=new URLSearchParams(location.search);var p=sp.get('theme');var t=p||(localStorage.getItem('airxiv_theme')||'blue');if(p==='classic'||p==='blue'){localStorage.setItem('airxiv_theme',p);}if(t==='classic'){document.documentElement.removeAttribute('data-theme');}else{document.documentElement.setAttribute('data-theme','blue');}var palParam=sp.get('palette');if(palParam==='red'||palParam==='blue'){localStorage.setItem('airxiv_palette',palParam);}var pal=palParam||localStorage.getItem('airxiv_palette');if(pal==='red'||pal==='blue'){document.documentElement.setAttribute('data-palette',pal);}}catch(_){}})();</script>`;

export function renderDemoSwitcher(bodyId: string): string {
  const links = DEMO_PAGES.map((p) => {
    const cur = p.id === bodyId ? ' aria-current="page"' : '';
    return `<a href="${p.path}"${cur}>${escHtml(p.label)}</a>`;
  }).join(' &middot; ');

  const defaultRed = bodyId === 'home4' || bodyId === 'home2' || bodyId === 'classic';
  const defaultBtnLabel = defaultRed ? 'Palette: Red' : 'Palette: Blue';

  return `<nav class="demo-sw" aria-label="Homepage demos">
  ${links}
  <span class="demo-sw-k">&larr; / &rarr;</span>
  <span class="demo-sw-sep" aria-hidden="true">|</span>
  <button type="button" id="airxiv-palette-btn" class="demo-sw-btn">${defaultBtnLabel}</button>
</nav>
<script>(function(){var o=['/','/classic','/home1','/home2','/home3','/home4'],i=o.indexOf(location.pathname);if(i>=0){document.addEventListener('keydown',function(e){if(e.altKey||e.ctrlKey||e.metaKey||e.shiftKey)return;var t=e.target;if(t&&(/^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName)||t.isContentEditable))return;var n=e.key==='ArrowRight'?i+1:e.key==='ArrowLeft'?i-1:-1;if(n>=0&&n<o.length)location.href=o[n];});}var btn=document.getElementById('airxiv-palette-btn');if(btn){var doc=document.documentElement,isDefaultRed=document.body&&(document.body.id==='home4'||document.body.id==='home2'||document.body.id==='classic');function isRed(){var cur=doc.getAttribute('data-palette');if(cur==='red')return true;if(cur==='blue')return false;return isDefaultRed;}function sync(){btn.textContent=isRed()?'Palette: Red':'Palette: Blue';}sync();btn.addEventListener('click',function(){var next=isRed()?'blue':'red';doc.setAttribute('data-palette',next);try{localStorage.setItem('airxiv_palette',next);}catch(_){}sync();});}})();</script>`;
}

export function renderSiteHeader(session: SessionData | null): string {
  const authHtml = session
    ? `<a href="/user" class="ds-site-header-login">${escHtml(session.username)}</a>`
    : `<a href="/login" class="ds-site-header-login">Log in</a>`;

  return `<div id="ds-announcement"></div>
<script src="/static/design-system/chrome/banner.js" defer></script>
<script src="/static/design-system/chrome/header.js" defer></script>
<header class="ds-site-header">
  <a href="/" class="ds-site-header-logo" aria-label="AI-RXIV home">
    <span class="archive-logo"><img src="/static/design-system/logos/ai-rxiv-logo.svg?v=5" width="134" height="30" alt=""></span>
  </a>
  <a id="ds-search-toggle" class="ds-site-header-search-link" href="/search" aria-controls="ds-search-overlay" aria-expanded="false">
    <svg class="ds-nav-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">
      <circle cx="11" cy="11" r="8"/>
      <line x1="21" y1="21" x2="16.65" y2="16.65"/>
    </svg>
    <span>Search</span>
  </a>
  <button type="button" id="ds-nav-toggle" class="ds-site-header-nav-toggle"
    aria-label="Open menu" aria-controls="ds-site-header-nav" aria-expanded="false">
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">
      <line x1="3" y1="6" x2="21" y2="6"/><line x1="3" y1="12" x2="21" y2="12"/><line x1="3" y1="18" x2="21" y2="18"/>
    </svg>
  </button>
  <nav class="ds-site-header-nav" id="ds-site-header-nav" aria-label="Main navigation">
    <a href="/submit">Submit</a>
    <span class="ds-site-header-divider" aria-hidden="true"></span>
${authHtml}  </nav>
</header>
<div class="ds-search-overlay" id="ds-search-overlay" hidden>
  <div class="ds-search-overlay-panel" role="search">
    <form method="GET" action="/search" style="display:flex;gap:8px;align-items:center;">
      <label for="ds-search-input" class="is-sr-only">Search AI-RXIV</label>
      <input type="text" name="query" id="ds-search-input" class="ds-input" autocomplete="off"
        placeholder="Search papers by title, author, abstract, or ID..." style="flex:1;min-width:0;">
      <input type="hidden" name="searchtype" value="all">
      <button type="submit" style="height:38px;padding:0 16px;background:#16529a;color:#fff;border:1px solid #16529a;border-radius:3px;font-weight:600;cursor:pointer;white-space:nowrap;">Search</button>
    </form>
    <p class="ds-hint">
      Press Enter to search &middot; <a href="/search/advanced">Advanced search</a>
    </p>
  </div>
</div>`;
}

export function renderSiteFooter(hasContact = false): string {
  const links: Array<[string, string]> = [
    ['/about', 'About'],
    ['/help', 'Help'],
    ...(hasContact ? ([['/help/contact', 'Contact']] as Array<[string, string]>) : []),
    ['/help/subscribe', 'Feeds'],
    ['/help/license', 'Copyright'],
    ['/help/policies/privacy_policy', 'Privacy'],
    ['/help/web_accessibility', 'Accessibility'],
    ['/status', 'Statistics'],
    ['/about/not-yet', 'Not built yet'],
  ];

  const navHtml = links
    .map(([href, label]) => `<a href="${href}">${escHtml(label)}</a>`)
    .join(' <span class="ds-site-footer-sep" aria-hidden="true">&middot;</span>\n        ');

  return `<footer class="ds-site-footer">
  <div class="ds-site-footer-grid">
    <div class="ds-site-footer-main">
      <nav class="ds-site-footer-links" aria-label="Site navigation">
        ${navHtml}
      </nav>
    </div>
  </div>
</footer>`;
}

export function renderPage(opts: LayoutOptions): string {
  const headerHtml = renderSiteHeader(opts.session);
  const footerHtml = renderSiteFooter(Boolean(opts.hasContact));
  const showDemoSwitcher =
    opts.bodyId === 'front' ||
    opts.bodyId === 'home1' ||
    opts.bodyId === 'home2' ||
    opts.bodyId === 'home3' ||
    opts.bodyId === 'home4';
  const switcherHtml = showDemoSwitcher && opts.bodyId ? `\n${renderDemoSwitcher(opts.bodyId)}` : '';

  if (opts.mode === 'browse') {
    const bodyAttr = opts.bodyId ? ` id="${escAttr(opts.bodyId)}"` : '';
    return `<!DOCTYPE html>
<html lang="en" data-theme="blue">

<head>${THEME_AND_PALETTE_BOOTSTRAP}  <title>${escHtml(opts.title)}</title>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <link rel="icon" type="image/svg+xml" sizes="any" href="/favicon.svg?v=5">
  <meta name="theme-color" content="#131e2e">
  <link rel="stylesheet" type="text/css" media="screen" href="/static/browse/css/arXiv.css" />
  <link rel="stylesheet" type="text/css" media="print" href="/static/browse/css/arXiv-print.css" />
  <link rel="stylesheet" type="text/css" media="screen" href="/static/browse/css/browse_search.css" />
  <link rel="stylesheet" href="/static/design-system/design-system-components.css">
  <link rel="stylesheet" href="/static/design-system/fonts.css">${opts.extraHead ?? ''}
  <link rel="stylesheet" href="/static/design-system/ai-rxiv-theme.css?v=7"></head>

<body${bodyAttr}><div class="flex-wrap-footer">
    <a href="#content" class="ds-skip-link">Skip to main content</a>
${headerHtml}

    <main>
      <div id="content">
${opts.content}
      </div>
    </main>

${footerHtml}  </div>${switcherHtml}

</body>

</html>`;
  }

  // 'base' mode (login, user, register, submit)
  return `<!DOCTYPE html>
<html lang="en" data-theme="blue">
  <head>
    ${THEME_AND_PALETTE_BOOTSTRAP}
    <meta charset="utf-8"/>
    <meta name="viewport" content="width=device-width, initial-scale=1"/>
    <link rel="icon" type="image/svg+xml" sizes="any" href="/favicon.svg?v=5">
    <meta name="theme-color" content="#131e2e">
    <title>${escHtml(opts.title)}</title>
    <link rel="stylesheet" href="/static/base/css/arxivstyle.css" />
    <link rel="stylesheet" href="/static/design-system/design-system-components.css">
    <link rel="stylesheet" href="/static/design-system/fonts.css">${opts.extraHead ?? ''}
    <link rel="stylesheet" href="/static/design-system/ai-rxiv-theme.css?v=7">
  </head>
  <body>
  <a href="#main-container" class="ds-skip-link">Skip to main content</a>
${headerHtml}
  <main class="container" id="main-container">
${opts.content}
  </main>
${footerHtml}
  </body>
</html>`;
}
