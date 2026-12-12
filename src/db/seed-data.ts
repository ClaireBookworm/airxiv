import papers from '../../data/papers.json';

export interface SeedPaperInput {
  id: string;
  title: string;
  abstract: string;
  authors: { name: string; affiliation?: string }[];
  primaryCategory: string;
  categories: string[];
  comments?: string | null;
  journalRef?: string | null;
  reportNo?: string | null;
  mscClass?: string | null;
  acmClass?: string | null;
  doi?: string | null;
  licenseUri?: string;
  submitterName: string;
  submittedAt: string;
  updatedAt?: string;
  announcedDate: string;
  pdfSizeBytes?: number;
  hasHtml?: boolean;
  blogLinksCount?: number;
  dblpUrl?: string | null;
  versions?: { version: number; submittedAt: string; sizeBytes: number }[];
}

// Real papers mirrored from arXiv (metadata only; PDFs link to arxiv.org).
// Same file the production import script sends to /api/v1/ingest/batch.
export const SEED_PAPERS: SeedPaperInput[] = papers as unknown as SeedPaperInput[];
