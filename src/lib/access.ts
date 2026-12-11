import type { PaperRow, PaperVersionRow } from '../types';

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
  const isWithdrawn =
    vRow?.source_type === 'withdrawn' ||
    (paper.status === 'withdrawn' && ver === paper.latest_version);

  const versionInvalid =
    vRow !== undefined && vRow !== null && vRow.validation_status !== 'valid';

  const versionSuffix =
    activeVersion !== undefined && activeVersion !== paper.latest_version
      ? `v${activeVersion}`
      : '';

  const pdf =
    paper.has_pdf === 1 && !isWithdrawn && !versionInvalid
      ? `/pdf/${paper.id}${versionSuffix}`
      : null;

  const src =
    paper.has_src === 1 &&
    vRow !== undefined &&
    vRow !== null &&
    vRow.validation_status === 'valid' &&
    vRow.source_type !== 'withdrawn' &&
    typeof vRow.src_r2_key === 'string' &&
    vRow.src_r2_key.trim().length > 0 &&
    !isWithdrawn
      ? `/src/${paper.id}v${ver}`
      : null;

  return { pdf, src };
}
