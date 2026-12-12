import type { SessionData } from '../types';
import type { PopulatedCategoryCounts } from '../db/papers';
import { ALL_CATEGORIES, ARXIV_GROUPS, HOME_DROPDOWN_GROUPS } from '../lib/taxonomy';
import { escAttr, escHtml } from '../lib/format';
import { renderDemoSwitcher } from './layout';

/**
 * 1:1 pixel-exact reconstruction of the classic pre-redesign (2024) arXiv.org homepage,
 * served on the alternate route `/classic` (and `/retro`) using the verbatim 2024
 * `arXiv.css` + `browse_search.css` stylesheets and exact DOM structure, branded for AI-RXIV.
 */
export function renderClassic2024HomePage(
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
      ? populatedGroupNames.map((n) => n.toLowerCase()).join(', ')
      : ARXIV_GROUPS.map((g) => g.name.toLowerCase()).join(', ');

  const dropdownGroups = filterEmpty
    ? HOME_DROPDOWN_GROUPS.filter((g) => populatedGroupIds.has(g.id))
    : HOME_DROPDOWN_GROUPS;

  const optionsHtml = dropdownGroups
    .map((g, idx) => {
      const selected = idx === 0 ? ' selected="selected"' : '';
      return `        <option value="${escAttr(g.id)}"${selected}>${escHtml(g.name)}</option>`;
    })
    .join('\n');

  const authLink = session
    ? `<a href="/user">${escHtml(session.username)}</a>`
    : `<a href="/login">Login</a>`;

  const contactLi = hasContact
    ? `                <li>
                  <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" class="icon filter-black" role="presentation"><title>contact AI-RXIV</title><path d="M502.3 190.8c3.9-3.1 9.7-.2 9.7 4.7V400c0 26.5-21.5 48-48 48H48c-26.5 0-48-21.5-48-48V195.6c0-5 5.7-7.8 9.7-4.7 22.4 17.4 52.1 39.5 154.1 113.6 21.1 15.4 56.7 47.8 92.2 47.6 35.7.3 72-32.8 92.3-47.6 102-74.1 131.6-96.3 154-113.7zM256 320c23.2.4 56.6-29.2 73.4-41.4 132.7-96.3 142.8-104.7 173.4-128.7 5.8-4.5 9.2-11.5 9.2-18.9v-19c0-26.5-21.5-48-48-48H48C21.5 64 0 85.5 0 112v19c0 7.4 3.4 14.3 9.2 18.9 30.6 23.9 40.7 32.4 173.4 128.7 16.8 12.2 50.2 41.8 73.4 41.4z"/></svg>
                  <a href="/help/contact"> Contact</a>
                </li>\n`
    : '';

  const canonicalHead = origin
    ? `\n  <link rel="canonical" href="${escAttr(origin)}/classic" />`
    : '';

  const switcherHtml = renderDemoSwitcher('classic');

  return `<!DOCTYPE html>
<html lang="en" data-palette="red">

<head>
  <script>(function(){try{var sp=new URLSearchParams(location.search);var sh=sp.get('shade');var valid=['red','ultramarine','cobalt','yale','sapphire','prussian'];if(sh&&valid.indexOf(sh)>=0){localStorage.setItem('airxiv_classic_shade',sh);}var saved=sh||localStorage.getItem('airxiv_classic_shade');var p=sp.get('palette');if(p==='red'||p==='blue'){localStorage.setItem('airxiv_palette',p);}var pal=p||localStorage.getItem('airxiv_palette')||'red';if(saved&&valid.indexOf(saved)>=0){document.documentElement.setAttribute('data-shade',saved);document.documentElement.setAttribute('data-palette',saved==='red'?'red':'blue');}else if(pal==='blue'){document.documentElement.setAttribute('data-shade','cobalt');document.documentElement.setAttribute('data-palette','blue');}else{document.documentElement.setAttribute('data-shade','red');document.documentElement.setAttribute('data-palette','red');}}catch(_){}})();</script>
  <title>AI-RXIV.org e-Print archive (Classic 2024)</title>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <link rel="icon" type="image/svg+xml" sizes="any" href="/favicon.svg?v=5" />
  <meta name="theme-color" content="#b31b1b" />
  <meta name="description" content="AI-RXIV classic 2024 view — open-access archive of ${escAttr(totalCountText)} research papers written or discovered by AI systems." />${canonicalHead}
  <link rel="stylesheet" type="text/css" media="screen" href="/static/classic2024/arXiv.css?v=5" />
  <link rel="stylesheet" type="text/css" media="print" href="/static/browse/css/arXiv-print.css?v=5" />
  <link rel="stylesheet" type="text/css" media="screen" href="/static/classic2024/browse_search.css?v=5" />
  <style>
    /* Classic shade tokens (arXiv Red + 5 potent institutional blues) */
    :root { --hdr-bg: #b31b1b; --hdr-btn: #711111; --hdr-btn-hover: #440a0a; --hdr-pill-hover: #f5dede; }
    html[data-shade="ultramarine"] { --hdr-bg: #1338be; --hdr-btn: #0b2278; --hdr-btn-hover: #06154d; --hdr-pill-hover: #e2e9fc; }
    html[data-shade="cobalt"],
    html[data-palette="blue"]:not([data-shade]) { --hdr-bg: #1b56b3; --hdr-btn: #103570; --hdr-btn-hover: #0a224a; --hdr-pill-hover: #e4eefb; }
    html[data-shade="yale"] { --hdr-bg: #0f4d92; --hdr-btn: #092f5b; --hdr-btn-hover: #051d3a; --hdr-pill-hover: #e3edf8; }
    html[data-shade="sapphire"] { --hdr-bg: #003b8e; --hdr-btn: #002459; --hdr-btn-hover: #001638; --hdr-pill-hover: #e0eaf7; }
    html[data-shade="prussian"] { --hdr-bg: #0b3b66; --hdr-btn: #06233e; --hdr-btn-hover: #031526; --hdr-pill-hover: #e3edf5; }
    #header { background-color: var(--hdr-bg) !important; }
    .search-block .button { background-color: var(--hdr-btn) !important; }
    .search-block .button:hover,
    .search-block .button:focus { background-color: var(--hdr-btn-hover) !important; }
    #cu-identity #support-ack a.btn-header-donate { color: var(--hdr-bg) !important; border-color: var(--hdr-bg) !important; }
    #cu-identity #support-ack a.btn-header-donate:hover { background-color: var(--hdr-pill-hover) !important; color: var(--hdr-btn-hover) !important; }
    /* Tight, well-proportioned classic header (no bloated bar or oversized logo) */
    #cu-identity { margin: 0 !important; padding: 4px 14px; min-height: 48px; align-items: center; box-sizing: border-box; }
    #cu-logo { height: auto !important; top: 0 !important; left: 0 !important; padding: 4px 0 !important; }
    #cu-logo a { display: inline-block; line-height: 0; }
    #cu-logo a img { width: 164px !important; height: auto !important; display: block; }
    #support-ack { padding: 4px 0 !important; margin: 0 !important; justify-content: flex-end !important; }
    #header { padding: 8px 0 9px 0 !important; }
    #header h1 { line-height: 0; padding: 6px 0 0 12px !important; }
    #header h1 a { display: inline-block; line-height: 0; }
    #header h1 img { display: block; height: 36px !important; width: auto !important; }
    .mobile-header { background-color: var(--hdr-bg); padding: 8px 14px; }
    .mobile-header .mob-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
    .mobile-header .mob-logo { display: inline-flex; align-items: center; line-height: 0; }
    .mobile-header .mob-logo img { height: 32px; width: auto; display: block; }
    .mobile-header .mob-nav { display: flex; align-items: center; gap: 14px; font-size: 14px; }
    .mobile-header .mob-nav a,
    .mobile-header .mob-nav a:visited { color: #ffffff !important; text-decoration: none; font-weight: 500; }
    .mobile-header .mob-nav a:hover { text-decoration: underline; }
    body#front { padding-bottom: 52px; }
    .shade-bar {
      display: inline-flex; align-items: center; gap: 6px; margin-left: 8px; vertical-align: middle;
    }
    .shade-dot {
      display: inline-flex; align-items: center; gap: 4px;
      padding: 2px 7px; border-radius: 2px; border: 1px solid #ccc;
      background: #fff; color: #222; cursor: pointer;
      font: 500 11px/1.2 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    }
    .shade-dot .sw {
      width: 10px; height: 10px; border-radius: 50%; display: inline-block; border: 1px solid rgba(0,0,0,0.2);
    }
    .shade-dot[aria-pressed="true"] {
      border-color: #111; background: #f0f0f0; font-weight: 700;
    }
    .demo-sw {
      position: fixed; bottom: 0; left: 0; right: 0; z-index: 40;
      background: rgba(255, 255, 255, 0.96);
      border-top: 1px solid #d4d4d4;
      padding: 6px 16px;
      font: 12px/1.4 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      color: #555;
      text-align: center;
      backdrop-filter: blur(4px);
    }
    .demo-sw a { color: #0055a5; text-decoration: none; padding: 2px 5px; }
    .demo-sw a:hover { text-decoration: underline; }
    .demo-sw a[aria-current="page"] { color: #111; font-weight: 700; text-decoration: underline; }
    .demo-sw-k { color: #888; margin-left: 8px; }
    .demo-sw-sep { color: #bbb; margin: 0 8px; }
    .demo-sw-btn {
      font: 600 11.5px/1.2 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      padding: 3px 9px;
      border-radius: 2px;
      border: 1px solid #b31b1b;
      background: #b31b1b;
      color: #fff;
      cursor: pointer;
    }
    html[data-palette="blue"] .demo-sw-btn {
      background: #eef3f9;
      color: #16529a;
      border-color: #9bb8dc;
    }
  </style>
</head>

<body id="front" class="with-cu-identity">
  <div class="flex-wrap-footer">
    <header>
      <a href="#content" class="is-sr-only">Skip to main content</a>
      <!-- start desktop header -->
      <div class="columns is-vcentered is-hidden-mobile" id="cu-identity">
        <div class="column" id="cu-logo">
          <a href="/about"><img src="/static/classic2024/ai-rxiv-id-white.svg?v=5" alt="About AI-RXIV Archive" /></a>
        </div><div class="column" id="support-ack">
          <span id="support-ack-url">Open access to AI-authored and AI-discovered research. <a href="/about">About AI-RXIV</a>.</span>
          <a href="/submit" class="btn-header-donate">Submit</a>
        </div>
      </div>

      <div id="header" class="is-hidden-mobile">
<h1><a href="/" aria-label="AI-RXIV home"><img src="/static/classic2024/ai-rxiv-logo-white.svg?v=5" alt="AI-RXIV" style="height:36px;" /></a></h1><div class="login">
  ${authLink}
</div>          <div class="search-block level-right">
          <form class="level-item mini-search" method="GET" action="/search">
            <div class="field has-addons">
              <div class="control">
                <input class="input is-small" type="text" name="query" placeholder="Search..." aria-label="Search term or terms" />
                <p class="help"><a href="/help">Help</a> | <a href="/search/advanced">Advanced Search</a></p>
              </div>
              <div class="control">
                <div class="select is-small">
                  <select name="searchtype" aria-label="Field to search">
                    <option value="all" selected="selected">All fields</option>
                    <option value="title">Title</option>
                    <option value="author">Author</option>
                    <option value="model">AI model</option>
                    <option value="abstract">Abstract</option>
                    <option value="paper_id">AI-RXIV identifier</option>
                  </select>
                </div>
              </div>
              <input type="hidden" name="source" value="header" />
              <button class="button is-small is-cul-darker" type="submit">Search</button>
            </div>
          </form>
        </div>
      </div><!-- /end desktop header -->

      <div class="mobile-header">
        <div class="mob-row">
          <a href="/" class="mob-logo" aria-label="AI-RXIV home"><img src="/static/classic2024/ai-rxiv-logo-white.svg?v=5" alt="AI-RXIV" /></a>
          <nav class="mob-nav" aria-label="Mobile navigation">
            <a href="/search">Search</a>
            <a href="/submit">Submit</a>
            ${authLink}
          </nav>
        </div>
      </div><!-- /end mobile-header -->
    </header>

    <main>
      <div id="content">
<div class="columns">
  <div class="column intro-and-news is-half-desktop">
    <p class="tagline">AI-RXIV is a free distribution service and an open-access archive for ${escHtml(totalCountText)}
      scholarly articles written or discovered by AI systems in the fields of ${escHtml(groupPhrase)}.
      Materials on this site are not peer-reviewed by AI-RXIV.
    </p>
    <form name="home-adv-search" class="home-search" action="/multi" method="get" role="search">
      <label for="search-category">Subject search and browse:</label><br />
      <select name="group" title="Search in" id="search-category">
${optionsHtml}
      </select>
      <input type="submit" value="Search" />
      <input type="submit" name="/catchup" value="Catchup" />
    </form>
  </div>
</div>

${sectionsBody}

<hr />
<h2>About AI-RXIV</h2>
<ul>
  <li><a href="/about">General information</a></li>
  <li><a href="/help/submit">How to Submit to AI-RXIV</a></li>
  <li><a href="/about/not-yet">What is not built yet</a></li>
  <li><a href="/demo">Suggested Searches &amp; Full Taxonomy</a></li>
</ul>

      </div>
    </main>

    <footer style="clear: both;">
      <div class="columns is-desktop" role="navigation" aria-label="Secondary" style="margin: -0.75em -0.75em 0.75em -0.75em">
        <!-- Macro-Column 1 -->
        <div class="column" style="padding: 0;">
          <div class="columns">
            <div class="column">
              <ul style="list-style: none; line-height: 2;">
                <li><a href="/about">About</a></li>
                <li><a href="/help">Help</a></li>
              </ul>
            </div>
            <div class="column">
              <ul style="list-style: none; line-height: 2;">
${contactLi}                <li>
                  <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" class="icon filter-black" role="presentation"><title>subscribe to AI-RXIV feeds</title><path d="M476 3.2L12.5 270.6c-18.1 10.4-15.8 35.6 2.2 43.2L121 358.4l287.3-253.2c5.5-4.9 13.3 2.6 8.6 8.3L176 407v80.5c0 23.6 28.5 32.9 42.5 15.8L282 426l124.6 52.2c14.2 6 30.4-2.9 33-18.2l72-432C515 7.8 493.3-6.8 476 3.2z"/></svg>
                  <a href="/help/subscribe"> Feeds &amp; API</a>
                </li>
                <li><a href="/about/not-yet">Not built yet</a></li>
              </ul>
            </div>
          </div>
        </div>
        <!-- End Macro-Column 1 -->
        <!-- Macro-Column 2 -->
        <div class="column" style="padding: 0;">
          <div class="columns">
            <div class="column">
              <ul style="list-style: none; line-height: 2;">
                <li><a href="/help/license">Copyright</a></li>
                <li><a href="/help/policies/privacy_policy">Privacy Policy</a></li>
              </ul>
            </div>
            <div class="column sorry-app-links">
              <ul style="list-style: none; line-height: 2;">
                <li><a href="/help/web_accessibility">Web Accessibility Assistance</a></li>
                <li>
                  <p class="help">
                    <a class="a11y-main-link" href="/status">AI-RXIV Archive Statistics <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 512" class="icon filter-dark_grey" role="presentation"><path d="M224.3 273l-136 136c-9.4 9.4-24.6 9.4-33.9 0l-22.6-22.6c-9.4-9.4-9.4-24.6 0-33.9l96.4-96.4-96.4-96.4c-9.4-9.4-9.4-24.6 0-33.9L54.3 103c9.4-9.4 24.6-9.4 33.9 0l136 136c9.5 9.4 9.5 24.6.1 34z"/></svg></a>
                  </p>
                </li>
              </ul>
            </div>
          </div>
        </div>
        <!-- End Macro-Column 2 -->
      </div>
    </footer>
  </div>
${switcherHtml}
<script>
(function(){
  var nav = document.querySelector('.demo-sw');
  if (!nav) return;
  var oldBtn = document.getElementById('airxiv-palette-btn');
  if (oldBtn) oldBtn.style.display = 'none';
  var wrap = document.createElement('span');
  wrap.className = 'shade-bar';
  wrap.setAttribute('aria-label', 'Header shade options');
  var shades = [
    ['red', 'Red', '#b31b1b'],
    ['ultramarine', 'Ultramarine', '#1338be'],
    ['cobalt', 'Cobalt', '#1b56b3'],
    ['yale', 'Yale', '#0f4d92'],
    ['sapphire', 'Sapphire', '#003b8e'],
    ['prussian', 'Prussian', '#0b3b66']
  ];
  var doc = document.documentElement;
  function apply(id) {
    doc.setAttribute('data-shade', id);
    doc.setAttribute('data-palette', id === 'red' ? 'red' : 'blue');
    try { localStorage.setItem('airxiv_classic_shade', id); localStorage.setItem('airxiv_palette', id === 'red' ? 'red' : 'blue'); } catch (_) {}
    var btns = wrap.querySelectorAll('.shade-dot');
    for (var i = 0; i < btns.length; i++) {
      btns[i].setAttribute('aria-pressed', btns[i].dataset.shade === id ? 'true' : 'false');
    }
  }
  var cur = doc.getAttribute('data-shade') || 'red';
  shades.forEach(function(s) {
    var b = document.createElement('button');
    b.type = 'button';
    b.className = 'shade-dot';
    b.dataset.shade = s[0];
    b.title = s[1] + ' (' + s[2] + ')';
    b.innerHTML = '<span class="sw" style="background:' + s[2] + '"></span>' + s[1];
    b.setAttribute('aria-pressed', s[0] === cur ? 'true' : 'false');
    b.addEventListener('click', function(){ apply(s[0]); });
    wrap.appendChild(b);
  });
  nav.appendChild(wrap);
})();
</script>
</body>

</html>`;
}
