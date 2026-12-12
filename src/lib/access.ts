import type { PaperRow, PaperVersionRow } from '../types';
import { arxivPdfUrl, isNativeId } from './ids';

export interface FileAccessResult {
  pdf: string | null;
  src: string | null;
}

/**
 * Single source of truth for whether a paper version has live, downloadable PDF/source links.
 * List and search views call `fileAccess(paper)` without `vRow` so they never advertise `/src`.
 * Abstract pages pass `vRow` and `activeVersion` so links strictly mirror `handlePdfRequest` / `handleSrcRequest`.
 */
export function fileAccess(
  paper: PaperRow,
  vRow?: PaperVersionRow | null,
  activeVersion?: number
): FileAccessResult {
  const ver = activeVersion ?? paper.latest_version;
  const versioned = activeVersion !== undefined;

  if (versioned && (!vRow || vRow.version !== ver)) {
    return { pdf: null, src: null };
  }

  const isWithdrawn =
    vRow?.source_type === 'withdrawn' ||
    (paper.status === 'withdrawn' && ver === paper.latest_version);

  const versionInvalid =
    vRow !== undefined && vRow !== null && vRow.validation_status !== 'valid';

  if (isWithdrawn || versionInvalid) {
    return { pdf: null, src: null };
  }

  const suffix = versioned ? `v${ver}` : '';

  const hasPdf = vRow
    ? typeof vRow.pdf_r2_key === 'string' && vRow.pdf_r2_key.trim().length > 0
    : paper.has_pdf === 1;

  const hasSource =
    vRow !== undefined &&
    vRow !== null &&
    typeof vRow.src_r2_key === 'string' &&
    vRow.src_r2_key.trim().length > 0;

  return {
    // mirrored arXiv papers without a hosted copy link to arXiv's own PDF
    pdf: hasPdf ? `/pdf/${paper.id}${suffix}` : (paper.source === 'sciscape' || isNativeId(paper.id)) ? null : arxivPdfUrl(paper.id, suffix),
    src: hasSource ? `/src/${paper.id}v${ver}` : null,
  };
}
