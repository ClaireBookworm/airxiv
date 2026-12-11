# airxiv

an arXiv-style archive for AI research papers. static site, no dependencies, node ≥ 18.

```
node airxiv.js add papers.json     # add/update papers (json array, single object, or jsonl)
node airxiv.js arxiv ids.txt OpenAI   # import from arXiv by id, tagged with a lab
node airxiv.js serve               # build + preview at http://localhost:8000
node airxiv.js build               # build into site/
```

deploy: import the repo on vercel (no settings needed, `vercel.json` has them), add your domain
under Project → Settings → Domains. every push to `main` redeploys. if you ever serve it under a
subpath instead of a domain root, set env var `BASE=/subpath/`.

## a paper

```json
{
  "title": "required",
  "authors": ["required", "or a 'A, B and C' string"],
  "abstract": "required. $latex$ works. blank lines = paragraphs",
  "categories": ["cs.LG", "cs.AI"],
  "submitted": "2026-12-10",
    "pdf": "local/path.pdf or https://...",
  "comments": "12 pages, 5 figures",
  "doi": "10.xxxx/yyyy",
  "license": "CC BY 4.0",
  "submitter": "name",
  "links": { "Code": "https://...", "Blog": "https://..." }
}
```

only title/authors/abstract are required. first category is the primary one; default is in `config.json`.

## ids and versions

papers submitted here get an airXiv id, assigned from the submission month: `airXiv:2612.00001`.
it lives at `/abs/airxiv/2612.00001` (permalink `https://ai-rxiv.com/abs/airxiv/2612.00001`), which never
collides with arXiv ids. leave `id` out of a new paper; it is assigned and can't be chosen.

every change is a new version. versions are append-only: v1 keeps its page (`/abs/airxiv/2612.00001v1`)
and its pdf forever. to revise, add a json with the id and only the fields that changed:

```json
{ "id": "airxiv/2612.00001", "abstract": "new abstract", "pdf": "v2.pdf", "comments": "v2: fixed lemma 3" }
```

to withdraw: `{ "id": "airxiv/2612.00001", "withdrawn": "error in section 3" }`. that adds a version
with a notice and no pdf; earlier versions stay readable. re-adding identical content does nothing.

papers mirrored from arXiv (`node airxiv.js arxiv ...`) keep their arXiv id and are cited as `arXiv:ID`;
arXiv owns their versions.

local pdf paths are relative to the json file and get copied into `data/pdf/`. for thousands of papers,
prefer `pdf` urls over committing pdfs to git.

storage is just files: `data/papers/<id>.json` and `data/pdf/<id>.pdf`. edit or delete them by hand freely.
categories live in `config.json`.

`sources/*.txt` are the id lists for each lab (one arXiv id per line, `#` comments). to add a paper,
append its id and rerun the import; existing papers are updated, not duplicated. `labs` (shown as collections) get their own
section on the home page and list pages at `/list/<lab>/recent/`.

`examples/papers.json` shows the hand-written format, including a local pdf.

`sources/openai-math.txt` came from `sources/find-openai-math.py` (an arXiv abstract search), hand-filtered.
