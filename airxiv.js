#!/usr/bin/env node
// airxiv — papers live in data/, the site is built into site/. no dependencies.
//   node airxiv.js add <file.json|file.jsonl>   add or update papers
//   node airxiv.js arxiv <ids.txt> [Lab]       import papers from the arXiv API by id
//   node airxiv.js build                        render site/
//   node airxiv.js serve [port]                 build, then serve site/ locally
const fs = require('fs'), path = require('path'), http = require('http');

const ROOT = __dirname;
const PAPERS = path.join(ROOT, 'data/papers'), PDFS = path.join(ROOT, 'data/pdf');
const OUT = path.join(ROOT, 'site');
const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
const B = (process.env.BASE || '/').replace(/\/?$/, '/'); // url prefix, e.g. /airxiv/ on github pages
const PER_PAGE = 50;

const CATS = {}, GROUP = {};
for (const g of cfg.groups) for (const [code, name] of g.categories) { CATS[code] = name; GROUP[code] = g.name; }

// ---------------------------------------------------------------- data

// two kinds of paper:
//   native  — submitted here. id "airxiv/YYMM.NNNNN", cited as airXiv:YYMM.NNNNN. has versions[], each
//             an immutable snapshot (v1, v2, ...) with its own pdf. revisions append; nothing is overwritten.
//   arXiv   — mirrored from arXiv. id is the arXiv id, cited as arXiv:ID. arXiv owns its versions.
const NS = 'airxiv/';
const SNAP = ['title', 'authors', 'abstract', 'comments', 'categories', 'license', 'withdrawn']; // per-version fields
const isNative = p => p.id.startsWith(NS);
const label = (p, v) => (isNative(p) ? `airXiv:${p.id.slice(NS.length)}` : `arXiv:${p.id}`) + (v ? `v${v}` : '');
const fileOf = id => path.join(PAPERS, id.replace('/', '_') + '.json');
const isUrl = s => /^https?:\/\//.test(s);

function load() {
  if (!fs.existsSync(PAPERS)) return [];
  return fs.readdirSync(PAPERS).filter(f => f.endsWith('.json'))
    .map(f => {
      const p = JSON.parse(fs.readFileSync(path.join(PAPERS, f), 'utf8'));
      if (p.versions) {
        for (const v of p.versions) {
          v.pdfHref = v.pdf ? (isUrl(v.pdf) ? v.pdf : `${B}pdf/${v.pdf}`) : null;
          if (v.pdf && !isUrl(v.pdf) && fs.existsSync(path.join(PDFS, v.pdf))) v.pdfSize = fs.statSync(path.join(PDFS, v.pdf)).size;
        }
        const last = p.versions.at(-1);
        p.pdfSize = last.pdfSize;
        p.pdfHref = last.pdf && !isUrl(last.pdf) ? `${B}pdf/${p.id}.pdf` : last.pdfHref; // unversioned = latest
        return p;
      }
      const local = path.join(PDFS, p.id + '.pdf');
      if (fs.existsSync(local)) p.pdfSize = fs.statSync(local).size, p.pdfHref = `${B}pdf/${p.id}.pdf`;
      else p.pdfHref = p.pdf || null;
      return p;
    })
    .sort((a, b) => b.submitted.localeCompare(a.submitted) || b.id.localeCompare(a.id));
}

function nextNative(date) {
  const yymm = date.slice(2, 4) + date.slice(5, 7), pre = `airxiv_${yymm}.`;
  let n = 0;
  for (const f of fs.readdirSync(PAPERS)) if (f.startsWith(pre)) n = Math.max(n, parseInt(f.slice(pre.length), 10));
  return `${yymm}.${String(n + 1).padStart(5, '0')}`;
}

// new paper (no id) -> v1 under a fresh airXiv id. existing airXiv id -> new version, if anything changed.
// fields left out of a revision carry over from the previous version. {"id", "withdrawn": "reason"} withdraws.
function addNative(p, dir) {
  const now = new Date().toISOString();
  let paper;
  if (p.id) {
    if (!fs.existsSync(fileOf(p.id))) throw new Error(`no paper ${p.id}. new papers must leave "id" out; it is assigned.`);
    paper = JSON.parse(fs.readFileSync(fileOf(p.id), 'utf8'));
  } else {
    for (const k of ['title', 'authors', 'abstract'])
      if (!p[k]) throw new Error(`paper missing "${k}": ${JSON.stringify(p).slice(0, 100)}`);
    const date = p.submitted ? new Date(p.submitted).toISOString() : now;
    paper = { id: NS + nextNative(date), submitted: date, versions: [] };
  }
  const prev = paper.versions.at(-1) || {}, n = paper.versions.length + 1;
  const v = { date: n === 1 ? paper.submitted : (p.date ? new Date(p.date).toISOString() : now) };
  for (const k of SNAP) if (k !== 'withdrawn' && (p[k] ?? prev[k]) !== undefined) v[k] = p[k] ?? prev[k];
  if (p.withdrawn) v.withdrawn = p.withdrawn;

  let pdfBuf = null;
  if (p.withdrawn) delete v.pdf;
  else if (p.pdf && isUrl(p.pdf)) v.pdf = p.pdf;
  else if (p.pdf) {
    pdfBuf = fs.readFileSync(path.resolve(dir, p.pdf));
    const same = prev.pdf && !isUrl(prev.pdf) && fs.existsSync(path.join(PDFS, prev.pdf)) && pdfBuf.equals(fs.readFileSync(path.join(PDFS, prev.pdf)));
    if (same) { v.pdf = prev.pdf; pdfBuf = null; } else v.pdf = `${paper.id}v${n}.pdf`;
  } else if (prev.pdf) v.pdf = prev.pdf;

  const strip = x => JSON.stringify(Object.fromEntries(Object.entries(x).filter(([k]) => k !== 'date')));
  if (n > 1 && strip(prev) === strip(v)) return console.log(`unchanged ${label(paper)}`);

  if (pdfBuf) { fs.mkdirSync(path.join(PDFS, NS), { recursive: true }); fs.writeFileSync(path.join(PDFS, v.pdf), pdfBuf); }
  paper.versions.push(v);
  for (const k of SNAP) delete paper[k];
  Object.assign(paper, Object.fromEntries(Object.entries(v).filter(([k]) => SNAP.includes(k))));
  for (const k of ['links', 'labs', 'doi', 'submitter']) if (p[k]) paper[k] = p[k];
  fs.writeFileSync(fileOf(paper.id), JSON.stringify(paper, null, 2) + '\n');
  console.log(`${n === 1 ? 'added  ' : p.withdrawn ? 'withdrew' : 'revised'} ${label(paper, n)}  ${paper.title.slice(0, 60)}`);
}

function add(file) {
  const raw = fs.readFileSync(file, 'utf8');
  let items;
  try { items = [].concat(JSON.parse(raw)); }
  catch { items = raw.split('\n').filter(l => l.trim()).map(l => JSON.parse(l)); } // jsonl
  addPapers(items, path.dirname(file));
}

function addPapers(items, dir) {
  fs.mkdirSync(PAPERS, { recursive: true }); fs.mkdirSync(PDFS, { recursive: true });

  for (const p of items) {
    if (typeof p.authors === 'string') p.authors = p.authors.split(/\s*,\s*|\s+and\s+/);
    if (p.categories) p.categories = [].concat(p.categories);
    if (!p.id || String(p.id).startsWith(NS)) {
      if (!p.id) p.categories ||= [cfg.defaultCategory];
      addNative(p, dir);
      continue;
    }
    // mirrored arXiv paper: the arXiv id is kept, and re-importing refreshes it in place
    for (const k of ['title', 'authors', 'abstract'])
      if (!p[k]) throw new Error(`paper missing "${k}": ${JSON.stringify(p).slice(0, 100)}`);
    p.categories ||= [cfg.defaultCategory];
    p.submitted = (p.submitted ? new Date(p.submitted) : new Date()).toISOString();
    p.id = String(p.id).replace(/\//g, '_');
    if (p.pdf && !isUrl(p.pdf)) { // local file: copy it in
      fs.copyFileSync(path.resolve(dir, p.pdf), path.join(PDFS, p.id + '.pdf'));
      delete p.pdf;
    }
    const out = path.join(PAPERS, p.id + '.json');
    if (fs.existsSync(out)) { // keep labs from earlier imports
      const old = JSON.parse(fs.readFileSync(out, 'utf8'));
      if (old.labs || p.labs) p.labs = [...new Set([...(old.labs || []), ...(p.labs || [])])];
    }
    console.log(`${fs.existsSync(out) ? 'updated' : 'added  '} ${p.id}  ${p.title.slice(0, 70)}`);
    fs.writeFileSync(out, JSON.stringify(p, null, 2) + '\n');
  }
}

// arXiv API -> papers. ids.txt: one arXiv id per line, '#' starts a comment.
async function arxiv(file, lab) {
  const ids = fs.readFileSync(file, 'utf8').split('\n').map(l => l.replace(/#.*/, '').trim()).filter(Boolean);
  const unxml = s => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&amp;/g, '&');
  const tag = (x, t) => { const m = x.match(new RegExp(`<${t}[^>]*>([\\s\\S]*?)</${t}>`)); return m ? unxml(m[1]).trim() : ''; };
  const items = [];
  for (let i = 0; i < ids.length; i += 50) {
    if (i) await new Promise(r => setTimeout(r, 3000)); // arXiv asks for 3s between calls
    const res = await fetch(`https://export.arxiv.org/api/query?id_list=${ids.slice(i, i + 50).join(',')}&max_results=50`);
    if (!res.ok) throw new Error(`arXiv API: HTTP ${res.status}`);
    for (const [, e] of (await res.text()).matchAll(/<entry>([\s\S]*?)<\/entry>/g)) {
      const id = tag(e, 'id').replace(/^.*\/abs\//, '').replace(/v\d+$/, '');
      if (!tag(e, 'title') || !id) continue;
      const cats = [...e.matchAll(/<category[^>]*term="([^"]+)"/g)].map(m => m[1]);
      const prim = (e.match(/<arxiv:primary_category[^>]*term="([^"]+)"/) || [])[1] || cats[0];
      items.push({
        id,
        title: tag(e, 'title').replace(/\s+/g, ' '),
        authors: [...e.matchAll(/<name>([\s\S]*?)<\/name>/g)].map(m => unxml(m[1]).trim()),
        abstract: tag(e, 'summary').replace(/\n(?!\n)/g, ' ').replace(/ +/g, ' '),
        categories: [...new Set([prim, ...cats])].filter(c => /^[a-z-]+(\.[A-Za-z-]+)?$/.test(c)),
        submitted: tag(e, 'published'),
        comments: tag(e, 'arxiv:comment').replace(/\s+/g, ' ') || undefined,
        doi: tag(e, 'arxiv:doi') || undefined,
        pdf: `https://arxiv.org/pdf/${id}`,
        links: { 'arXiv': `https://arxiv.org/abs/${id}` },
        labs: lab ? [lab] : undefined,
      });
    }
  }
  const got = new Set(items.map(p => p.id));
  for (const id of ids) if (!got.has(id)) console.warn(`  not found on arXiv: ${id}`);
  addPapers(items, '.');
}

// ---------------------------------------------------------------- formatting

const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const catName = c => `${esc(CATS[c] || c)} (${esc(c)})`;
const subjects = p => p.categories.map((c, i) => i ? catName(c) : `<span class="primary-subject">${catName(c)}</span>`).join('; ');
const authorLinks = p => p.authors.map(a => `<a href="${B}search/?f=author&amp;q=${encodeURIComponent(a)}">${esc(a)}</a>`).join(', ');
const slug = s => s.toLowerCase().replace(/[^a-z0-9]+/g, '-');
const labLinks = p => (p.labs || []).map(l => `<a href="${listUrl(slug(l))}">${esc(l)}</a>`).join(', ');
const absUrl = p => `${B}abs/${p.id}/`;
const verUrl = (p, k) => `${B}abs/${p.id}v${k}/`;
const permalink = p => isNative(p) ? `${cfg.url}/abs/${p.id}` : `https://arxiv.org/abs/${p.id}`;
const listUrl = (c, n = 1) => `${B}list/${c}/recent/${n > 1 ? n + '/' : ''}`;
const day = iso => new Date(iso).toUTCString().slice(0, 16);               // Thu, 11 Dec 2026
const stamp = iso => new Date(iso).toUTCString().replace('GMT', 'UTC');   // Thu, 11 Dec 2026 18:23:01 UTC
const kb = n => `${Math.max(1, Math.round(n / 1024)).toLocaleString('en-US')} KB`;
const paras = s => esc(s).split(/\n\s*\n/).join('<br><br>');

function shell(title, body, crumbs = '', desc = cfg.tagline) {
  return `<!DOCTYPE html>
<html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<meta name="description" content="${esc(desc.slice(0, 300))}">
<meta property="og:site_name" content="${esc(cfg.name)}"><meta property="og:title" content="${esc(title)}">
<meta property="og:description" content="${esc(desc.slice(0, 300))}"><meta name="twitter:card" content="summary">
<link rel="icon" href="${B}static/favicon.svg" type="image/svg+xml"><link rel="icon" href="${B}favicon.ico" sizes="32x32">
<link rel="apple-touch-icon" href="${B}static/apple-touch-icon.png">
<link rel="stylesheet" href="${B}static/style.css">
<script>MathJax = { tex: { inlineMath: [['$', '$'], ['\\\\(', '\\\\)']] } };</script>
<script async src="https://cdn.jsdelivr.net/npm/mathjax@3/es5/tex-chtml.js"></script>
</head><body>
<header id="header"><div class="inner">
  <div class="brand"><a class="logo" href="${B}">${esc(cfg.name)}</a>${crumbs ? `<span class="crumbs"> &gt; ${crumbs}</span>` : ''}</div>
  <form class="search" action="${B}search/">
    <input name="q" type="text" placeholder="Search..." aria-label="Search term or terms">
    <select name="f" aria-label="Field to search">
      <option value="all">All fields</option><option value="title">Title</option><option value="author">Author</option>
      <option value="abstract">Abstract</option><option value="id">ID</option><option value="cat">Category</option>
    </select>
    <button>Search</button>
  </form>
</div></header>
<main id="content">
${body}
</main>
<footer id="footer"><div class="inner">
  <a href="${B}">${esc(cfg.name)}</a> · <a href="${listUrl('all')}">Recent</a> · <a href="${B}search/">Search</a>
</div></footer>
</body></html>
`;
}

// ---------------------------------------------------------------- pages

function homePage(papers) {
  const n = {};
  for (const p of papers) for (const c of p.categories) n[c] = (n[c] || 0) + 1;
  const groups = cfg.groups.map(g => `
<h2>${esc(g.name)}</h2>
<ul>${g.categories.map(([c, name]) => `
  <li><a href="${listUrl(c)}">${esc(name)}</a> (<strong>${esc(c)}</strong> <a href="${listUrl(c)}">recent</a>, <a href="${B}search/?f=cat&amp;q=${c}">search</a>)<span class="count">${n[c] || 0} paper${n[c] === 1 ? "" : "s"}</span></li>`).join('')}
</ul>`).join('');
  const labs = {};
  for (const p of papers) for (const l of p.labs || []) labs[l] = (labs[l] || 0) + 1;
  const labList = Object.keys(labs).length ? `
<h2>Collections</h2>
<ul>${Object.entries(labs).sort((a, b) => b[1] - a[1]).map(([l, k]) => `
  <li><a href="${listUrl(slug(l))}">${esc(l)}</a> (<a href="${listUrl(slug(l))}">recent</a>)<span class="count">${k} paper${k === 1 ? '' : 's'}</span></li>`).join('')}
</ul>` : '';
  return shell(cfg.name, `
<p class="tagline">${esc(cfg.tagline)}</p>
<p class="stats">${papers.length.toLocaleString('en-US')} papers · <a href="${listUrl('all')}">all recent submissions</a></p>
${labList}
${groups}`);
}

function entry(p, n) {
  return `
<dt><a name="item${n}">[${n}]</a> <a href="${absUrl(p)}" title="Abstract">${label(p)}</a>
  [${p.pdfHref ? `<a href="${esc(p.pdfHref)}" title="Download PDF">pdf</a>, ` : ''}<a href="${absUrl(p)}" title="Other formats">other</a>]</dt>
<dd><div class="meta">
  <div class="list-title mathjax"><span class="descriptor">Title:</span> ${esc(p.title)}</div>
  <div class="list-authors"><span class="descriptor">Authors:</span> ${authorLinks(p)}</div>
  ${p.comments ? `<div class="list-comments mathjax"><span class="descriptor">Comments:</span> ${esc(p.comments)}</div>` : ''}
  <div class="list-subjects"><span class="descriptor">Subjects:</span> ${subjects(p)}</div>
  ${p.labs ? `<div class="list-subjects"><span class="descriptor">Collection:</span> ${labLinks(p)}</div>` : ''}
</div></dd>`;
}

function listPages(code, name, ps) {
  const pages = Math.max(1, Math.ceil(ps.length / PER_PAGE));
  const perDay = {};
  for (const p of ps) perDay[day(p.submitted)] = (perDay[day(p.submitted)] || 0) + 1;
  const nav = cur => `<div class="paging">Total of ${ps.length} entries${pages > 1 ? ' : ' + Array.from({ length: pages }, (_, i) =>
    i + 1 === cur ? `<span>${i * PER_PAGE + 1}-${Math.min(ps.length, (i + 1) * PER_PAGE)}</span>`
      : `<a href="${listUrl(code, i + 1)}">${i * PER_PAGE + 1}-${Math.min(ps.length, (i + 1) * PER_PAGE)}</a>`).join(' ') : ''}</div>`;
  const out = [];
  for (let pg = 1; pg <= pages; pg++) {
    const start = (pg - 1) * PER_PAGE, slice = ps.slice(start, start + PER_PAGE);
    const days = [];
    slice.forEach((p, i) => {
      const d = day(p.submitted);
      if (!days.length || days.at(-1).d !== d) days.push({ d, items: [] });
      days.at(-1).items.push(entry(p, start + i + 1));
    });
    const body = `
<div id="dlpage">
<h1>${esc(name)}</h1>
<h2>Authors and titles for recent submissions</h2>
${nav(pg)}
${days.map(({ d, items }) => `<h3>${d} (showing ${items.length} of ${perDay[d]} entries)</h3>\n<dl>${items.join('')}\n</dl>`).join('\n') || '<p>No papers yet.</p>'}
${pages > 1 ? nav(pg) : ''}
</div>`;
    out.push([listUrl(code, pg), shell(`${name} recent submissions`, body, code === 'all' ? 'all' : esc(code))]);
  }
  return out;
}

function bibtex(p) {
  const key = (p.authors[0].split(' ').at(-1) + new Date(p.submitted).getUTCFullYear() + p.title.split(/\W+/).find(w => w.length > 3)).toLowerCase().replace(/[^a-z0-9]/g, '');
  return `@misc{${key},
      title={${p.title}},
      author={${p.authors.join(' and ')}},
      year={${new Date(p.submitted).getUTCFullYear()}},
      eprint={${isNative(p) ? p.id.slice(NS.length) : p.id}},
      archivePrefix={${isNative(p) ? cfg.name : 'arXiv'}},
      primaryClass={${p.categories[0]}},
      url={${permalink(p)}},
}`;
}

function absPage(paper, prev, next, k) {
  const vs = paper.versions || [{ date: paper.submitted, pdfHref: paper.pdfHref, pdfSize: paper.pdfSize }];
  const n = vs.length, cur = k || n, v = vs[cur - 1];
  const p = paper.versions ? { ...paper, ...v, pdfHref: k ? v.pdfHref : paper.pdfHref } : paper;
  const d = iso => `${new Date(iso).getUTCDate()} ${day(iso).slice(8)}`;
  const dateline = n === 1 ? `Submitted on ${d(vs[0].date)}`
    : cur === n ? `Submitted on ${d(vs[0].date)} (v1), last revised ${d(v.date)} (this version, v${cur})`
    : cur === 1 ? `Submitted on ${d(vs[0].date)} (this version), latest version ${d(vs[n - 1].date)} (v${n})`
    : `Submitted on ${d(vs[0].date)} (v1), revised ${d(v.date)} (this version, v${cur}), latest version ${d(vs[n - 1].date)} (v${n})`;
  const history = vs.map((x, i) => `<strong>${paper.versions && i + 1 !== cur ? `<a href="${verUrl(paper, i + 1)}">[v${i + 1}]</a>` : `[v${i + 1}]`}</strong> ${stamp(x.date)}${x.pdfSize ? ` (${kb(x.pdfSize)})` : ''}${x.withdrawn ? ' <em>(withdrawn)</em>' : ''}`).join('<br>\n    ');
  const prim = p.categories[0];
  const links = Object.entries(p.links || {}).map(([k, v]) => `<li><a class="abs-button" href="${esc(v)}">${esc(k)}</a></li>`).join('');
  const body = `
<div id="abs-outer">
<div class="leftcolumn">
  <div class="subheader"><h1>${esc(GROUP[prim] || prim)} &gt; ${esc(CATS[prim] || prim)}</h1></div>
  <div id="abs">
    ${p.withdrawn ? `<div class="notice">This paper has been withdrawn: ${esc(p.withdrawn)}</div>` : ''}
    ${cur < n ? `<div class="notice">This is an older version (v${cur}). <a href="${absUrl(paper)}">View the latest version (v${n})</a>.</div>` : ''}
    <div class="dateline">[${dateline}]</div>
    <h1 class="title mathjax"><span class="descriptor">Title:</span>${esc(p.title)}</h1>
    <div class="authors"><span class="descriptor">Authors:</span>${authorLinks(p)}</div>
    <blockquote class="abstract mathjax"><span class="descriptor">Abstract:</span>${paras(p.abstract)}</blockquote>
    <div class="metatable"><table>
      ${p.comments ? `<tr><td class="tablecell label">Comments:</td><td class="tablecell comments mathjax">${esc(p.comments)}</td></tr>` : ''}
      <tr><td class="tablecell label">Subjects:</td><td class="tablecell subjects">${subjects(p)}</td></tr>
      ${p.labs ? `<tr><td class="tablecell label">Collection:</td><td class="tablecell">${labLinks(p)}</td></tr>` : ''}
      ${p.doi ? `<tr><td class="tablecell label">DOI:</td><td class="tablecell"><a href="https://doi.org/${esc(p.doi)}">${esc(p.doi)}</a></td></tr>` : ''}
      <tr><td class="tablecell label">Cite as:</td><td class="tablecell arxivid"><a href="${absUrl(p)}">${label(p)}</a> [${esc(prim)}]${paper.versions ? `<br>(or <a href="${verUrl(paper, cur)}">${label(p, cur)}</a> [${esc(prim)}] for this version)` : ''}</td></tr>
      ${isNative(p) ? `<tr><td class="tablecell label">Permalink:</td><td class="tablecell"><a href="${esc(permalink(p))}">${esc(permalink(p))}</a></td></tr>` : ''}
    </table></div>
  </div>
  <div class="submission-history">
    <h2>Submission history</h2>
    From: ${esc(p.submitter || p.authors[0])}<br>
    ${history}
  </div>
</div>
<div class="extra-services">
  <div class="full-text">
    <h2>Access Paper:</h2>
    <ul>
      ${p.pdfHref ? `<li><a class="abs-button download-pdf" href="${esc(p.pdfHref)}">View PDF</a></li>` : '<li class="none">No PDF available</li>'}
      ${links}
    </ul>
    ${p.license ? `<div class="abs-license">${esc(p.license)}</div>` : ''}
  </div>
  <div class="browse">
    <h3>Current browse context:</h3>
    <div class="current">${esc(prim)}</div>
    <div class="prevnext">
      ${prev ? `<a href="${absUrl(prev)}" accesskey="p" title="previous in ${esc(prim)} (accesskey p)">&lt;&nbsp;prev</a>` : '<span>&lt;&nbsp;prev</span>'}
      &nbsp;|&nbsp;
      ${next ? `<a href="${absUrl(next)}" accesskey="n" title="next in ${esc(prim)} (accesskey n)">next&nbsp;&gt;</a>` : '<span>next&nbsp;&gt;</span>'}
    </div>
    <div class="list"><a href="${listUrl(prim)}">recent</a> | <a href="${B}search/?f=cat&amp;q=${esc(prim)}">search</a></div>
    ${p.categories.length > 1 ? `<div class="abs-switch-cat"><h3>Change to browse by:</h3>${p.categories.slice(1).map(c => `<a href="${listUrl(c)}">${esc(c)}</a>`).join('<br>')}</div>` : ''}
  </div>
  <div class="bib">
    <h3>Export citation</h3>
    <details><summary>BibTeX</summary><pre>${esc(bibtex(p))}</pre></details>
  </div>
</div>
</div>`;
  return shell(`[${label(p, k)}] ${p.title}`, body, `<a href="${listUrl(prim)}">${esc(prim)}</a> &gt; ${label(p, k)}`, p.abstract.replace(/\s+/g, ' '));
}

function searchPage() {
  return shell(`Search | ${cfg.name}`, `
<div id="search-page">
  <h1 class="title" id="search-heading">Search</h1>
  <div id="results"></div>
</div>
<script src="${B}static/search.js" data-base="${B}"></script>`, 'search');
}

// ---------------------------------------------------------------- build

function build() {
  const t = Date.now(), papers = load();
  fs.rmSync(OUT, { recursive: true, force: true });
  fs.mkdirSync(OUT, { recursive: true });
  fs.cpSync(path.join(ROOT, 'static'), path.join(OUT, 'static'), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'static/favicon.ico'), path.join(OUT, 'favicon.ico')); // browsers ask for /favicon.ico
  if (fs.existsSync(PDFS)) fs.cpSync(PDFS, path.join(OUT, 'pdf'), { recursive: true });
  const write = (url, html) => {
    const dir = path.join(OUT, url.slice(B.length));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'index.html'), html);
  };

  write(B, homePage(papers));
  write(`${B}search/`, searchPage());
  fs.writeFileSync(path.join(OUT, '404.html'), shell('Not found', '<h1>Not found</h1><p>No such page on this server.</p>'));

  const byCat = { all: papers };
  for (const p of papers) for (const c of p.categories) (byCat[c] ||= []).push(p);
  for (const c of Object.keys(CATS)) byCat[c] ||= [];
  for (const [c, ps] of Object.entries(byCat))
    for (const [url, html] of listPages(c, c === 'all' ? 'All submissions' : CATS[c] || c, ps)) write(url, html);
  const byLab = {};
  for (const p of papers) for (const l of p.labs || []) (byLab[l] ||= []).push(p);
  for (const [l, ps] of Object.entries(byLab))
    for (const [url, html] of listPages(slug(l), l, ps)) write(url, html);

  for (const p of papers) {
    const sib = byCat[p.categories[0]], i = sib.indexOf(p); // sib is newest-first
    write(absUrl(p), absPage(p, sib[i + 1], sib[i - 1]));
    for (let k = 1; k <= (p.versions || []).length; k++) write(verUrl(p, k), absPage(p, sib[i + 1], sib[i - 1], k));
    const last = p.versions?.at(-1)?.pdf; // unversioned pdf url serves the latest version
    if (last && !isUrl(last)) fs.copyFileSync(path.join(PDFS, last), path.join(OUT, 'pdf', p.id + '.pdf'));
  }

  fs.writeFileSync(path.join(OUT, 'search-index.json'), JSON.stringify(papers.map(p => ({
    i: p.id, x: label(p), t: p.title, a: p.authors, s: p.abstract, c: p.categories, l: p.labs || [], d: p.submitted, p: p.pdfHref, m: p.comments,
  }))));
  console.log(`built ${papers.length} papers into site/ in ${Date.now() - t}ms (base ${B})`);
}

function serve(port = 8000) {
  build();
  const types = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.json': 'application/json', '.pdf': 'application/pdf' };
  http.createServer((req, res) => {
    const u = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    let f = path.join(OUT, path.normalize(u.slice(B.length - 1)));
    if (!f.startsWith(OUT)) return res.writeHead(403).end();
    if (fs.existsSync(f) && fs.statSync(f).isDirectory()) {
      if (!u.endsWith('/')) return res.writeHead(301, { location: u + '/' }).end();
      f = path.join(f, 'index.html');
    }
    const ok = fs.existsSync(f);
    if (!ok) f = path.join(OUT, '404.html');
    res.writeHead(ok ? 200 : 404, { 'content-type': types[path.extname(f)] || 'application/octet-stream' });
    fs.createReadStream(f).pipe(res);
  }).listen(port, () => console.log(`http://localhost:${port}${B}`));
}

const [cmd, arg] = process.argv.slice(2);
if (cmd === 'add' && arg) add(arg);
else if (cmd === 'arxiv' && arg) arxiv(arg, process.argv[4]).catch(e => { console.error(e.message); process.exit(1); });
else if (cmd === 'build') build();
else if (cmd === 'serve') serve(+arg || 8000);
else console.log('usage: node airxiv.js add <papers.json|.jsonl> | arxiv <ids.txt> [Lab] | build | serve [port]');
