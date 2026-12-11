// client-side search over search-index.json. fine up to ~10k papers.
(() => {
  const B = document.currentScript.dataset.base;
  const params = new URLSearchParams(location.search);
  const q = (params.get('q') || '').trim(), f = params.get('f') || 'all', start = +params.get('start') || 0;
  const SIZE = 50, FIELD = { all: 'all', title: 'title', author: 'author', abstract: 'abstract', id: 'id', cat: 'category' };
  const form = document.querySelector('#header form');
  form.q.value = q; form.f.value = FIELD[f] ? f : 'all';
  const $ = document.getElementById('results'), heading = document.getElementById('search-heading');
  const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
  if (!q) { $.innerHTML = '<p>Type a query in the search box above.</p>'; return; }

  fetch(B + 'search-index.json').then(r => r.json()).then(idx => {
    const terms = q.toLowerCase().split(/\s+/);
    const text = p => ({
      title: p.t, author: p.a.join(' '), abstract: p.s, id: p.i, cat: p.c.join(' '),
    })[f] ?? [p.i, p.t, p.a.join(' '), p.s, p.c.join(' '), (p.l || []).join(' ')].join(' ');
    const hits = f === 'cat' ? idx.filter(p => p.c.includes(q))
      : idx.filter(p => { const h = text(p).toLowerCase(); return terms.every(t => h.includes(t)); });
    const page = hits.slice(start, start + SIZE);
    const date = iso => new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }).replace(/ (\d{4})$/, ', $1');
    const link = s => `?${new URLSearchParams({ q, f, start: s })}`;

    heading.textContent = hits.length
      ? `Showing ${start + 1}–${start + page.length} of ${hits.length} results for ${FIELD[f] || 'all'}: ${q}`
      : `Sorry, your query for ${FIELD[f] || 'all'}: ${q} produced no results.`;
    $.innerHTML = `
<ol class="breathe-horizontal" start="${start + 1}">${page.map(p => `
  <li class="arxiv-result">
    <p class="list-title"><a href="${B}abs/${p.i}/">${esc(p.x || "arXiv:" + p.i)}</a>${p.p ? ` <span>[<a href="${esc(p.p)}">pdf</a>]</span>` : ''}
      ${p.c.map((c, i) => `<span class="tag${i ? '' : ' primary'}">${esc(c)}</span>`).join(' ')}</p>
    <p class="title mathjax">${esc(p.t)}</p>
    <p class="authors"><span class="search-hit">Authors:</span> ${p.a.map(a => `<a href="?f=author&q=${encodeURIComponent(a)}">${esc(a)}</a>`).join(', ')}</p>
    <p class="abstract mathjax"><span class="search-hit">Abstract</span>: ${p.s.length > 300
      ? `<span class="abstract-short">${esc(p.s.slice(0, 300))}… <a href="#" class="more">▽ More</a></span><span class="abstract-full" hidden>${esc(p.s)} <a href="#" class="less">△ Less</a></span>`
      : esc(p.s)}</p>
    <p class="is-size-7"><span class="has-text-black-bis">Submitted</span> ${date(p.d)}</p>
    ${p.m ? `<p class="comments is-size-7"><span class="has-text-black-bis">Comments:</span> ${esc(p.m)}</p>` : ''}
  </li>`).join('')}
</ol>
<nav class="pagination">${start > 0 ? `<a href="${link(Math.max(0, start - SIZE))}">Previous</a>` : ''} ${start + SIZE < hits.length ? `<a href="${link(start + SIZE)}">Next</a>` : ''}</nav>`;

    $.onclick = e => {
      if (!e.target.matches('.more, .less')) return;
      e.preventDefault();
      const ab = e.target.closest('.abstract');
      ab.querySelector('.abstract-short').hidden = e.target.matches('.more');
      ab.querySelector('.abstract-full').hidden = e.target.matches('.less');
    };
    window.MathJax?.typesetPromise?.([$]);
  });
})();
