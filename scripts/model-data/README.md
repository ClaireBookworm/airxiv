# Model backfill evidence · 2026-12-11

These records are a one-time allowlist for [the offline planner](../../README.md#backfilling-disclosed-models). They add no runtime schema or dependencies. The public snapshot contains 44,488 unique IDs across nine AI-RXIV sitemaps. SHA-256 of the sorted IDs, one per line with a final LF, is `54e97e01d0f1118f09d933d7ee76da3b7664b8b0cc587deaae75d7ee0aad54a7`.

The allowlist covers 6,957 papers (6,726 SciScape and 231 other imports). Of these, 1,115 have multiple models. The other 37,531 snapshot IDs have no selected evidence.

A local SQLite rehearsal loaded all 44,488 public records as unclaimed single-version imports and applied migration 0016. It corrected 42,595 bylines. The backfill then populated 6,941 records, including 6,755 corrected imports and 186 other records. The latter include `2512.41577`, whose source explicitly credits Gemini 3 Pro despite a matching hash. The remaining 16 have conflicting or redundant AI Scientist credits that need separate review. These are planning counts. The public snapshot does not expose live ownership or complete version state.

## SciScape

The scan checked 31,313 SciScape links. Of these, 6,726 had specific model values from 111 distinct files, 24,524 lacked the file, 61 lacked a usable model label and two manifests were unavailable. The three largest archive sources were [Hugging Face](https://huggingface.co/datasets/anzahorodnii/sci-archive1/tree/df7cb376ac9c18e25811e7ad80c2e9f081ecda97/sci/publications), [Longshelf](https://longshelf.azaho.org/.well-known/sci/archive.json) and [azaho/sci-archive1](https://github.com/azaho/sci-archive1/tree/ae983f492270fa5e88a87cceb57465e08790bf22/sci/publications). [ClaireBookworm/sci-publications](https://github.com/ClaireBookworm/sci-publications/tree/07ca4afb7cbfce0b07c1c0e425f65417698a6473/sci/publications) supplied another 3,861 manifests.

Each line of `sciscape.tsv` contains the AI-RXIV ID, the SCI publication digest taken from the source URL, and the digest of `files/sciscape/agents.json`. Each digest in the third column maps to one reviewed model list in `disclosures.jsonl`. Identical files are shared across many publications. Model strings retain their original spelling and order, with case-insensitive deduplication within each file.

For each candidate, verify SHA-256 of the raw SCI manifest against the publication digest. Read the exact file path above and check both byte length and SHA-256 against its manifest entry. Read only explicit model values. A few historical files use a single agent object or a bare array. Exclude tools, missing values, placeholders, and ambiguous family-only labels. No model is inferred from a submitting account, campaign, neighboring record, hash bucket or AI-RXIV author.

For a spot check, use the paper's SCI archive descriptor from the [SciScape catalog](https://sciscape.io/api/catalog/publications) and the SCI CLI.

```sh
sci read "sha256:$PUBLICATION" --archive "$DESCRIPTOR" --file files/sciscape/agents.json --json
```

For an offline recheck, place unmodified manifest bytes at `DIR/manifests/<publication digest>` and each distinct disclosure at `DIR/agents/<file digest>`. Run `node scripts/backfill-models.mjs --verify-sci DIR`. This verifies content and label membership. It does not verify execution logs or independently establish what ran.

## Other sources

Each line of `other.jsonl` gives the AI-RXIV ID, collection, original URL, applicable field or catalog ID, credited labels and the selected model names. Match the original source link and identify the paper by its source ID or title. Retain concrete model labels only. For prose credits, remove tool, persona or vendor decorations when the underlying model is clear. A multi-model list may be partial.

- aiXiv and AiraXiv use AI-designated authors in the source metadata. JAIGP lists AI co-authors with optional versions. botXiv supplies model badges. ai.viXra.org includes explicit assistance statements in Comments.
- [slopXiv](https://slopxiv.org/) indexes evidence from author contributions, acknowledgments, run descriptions and generation reports. Exclude its inferred or undisclosed labels, models merely evaluated and reviewer-only credits. For the AI Scientist examples, match the exact example PDF URL and the named generator in [Appendix D](https://arxiv.org/abs/2408.06292). Separate imports with suspect generator or reviewer bylines require manual review before a model update.
- The rest of the archive remains unchanged. Screening the public metadata does not constitute a full-text review of every manuscript. Missing links and unverified or ambiguous attributions are reasons to abstain. This snapshot records publisher and source claims, with no independent assertion of authorship.
