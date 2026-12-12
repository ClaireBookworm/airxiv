/**
 * Zero-dependency spec-compliant PDF 1.4 generator for AI-RXIV demo/seed papers.
 * Renders an academic preprint PDF with a vertical left-margin AI-RXIV stamp
 * ("AI-RXIV:1706.03762v7 [cs.CL] 2 Aug 2023") in Academic Cobalt Blue,
 * title, authors, abstract, body sections, and valid xref table.
 */

import { paperLabel } from './ids';

function escapePdfText(text: string): string {
  return text
    .replace(/[^\x20-\x7e]/g, (ch) => {
      const map: Record<string, string> = {
        '\u2013': '-',
        '\u2014': '--',
        '\u2018': "'",
        '\u2019': "'",
        '\u201c': '"',
        '\u201d': '"',
        '\u00e9': 'e',
        '\u00e8': 'e',
        '\u00fc': 'u',
        '\u00f6': 'o',
        '\u00e4': 'a',
        '\u00f1': 'n',
        '\u00df': 'ss',
        '\u2264': '<=',
        '\u2265': '>=',
      };
      return map[ch] ?? ' ';
    })
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)');
}

function wrapLines(text: string, maxChars: number): string[] {
  const words = text.replace(/\s+/g, ' ').trim().split(' ');
  const lines: string[] = [];
  let current = '';
  for (const word of words) {
    if (!current) {
      current = word;
    } else if (current.length + 1 + word.length <= maxChars) {
      current += ' ' + word;
    } else {
      lines.push(current);
      current = word;
    }
  }
  if (current) lines.push(current);
  return lines;
}

export interface PdfPaperSpec {
  id: string;
  version: number;
  title: string;
  authors: string[];
  primaryCategory: string;
  categories: string[];
  abstract: string;
  dateLabel: string;
  comments?: string | null;
  journalRef?: string | null;
  doi?: string | null;
}

export function generateAcademicPdf(spec: PdfPaperSpec): Uint8Array {
  const encoder = new TextEncoder();
  const stamp = `${paperLabel(spec.id)}v${spec.version}  [${spec.primaryCategory}]  ${spec.dateLabel}`;

  const ops: string[] = [];

  // Vertical left-margin AI-RXIV watermark stamp in deep academic blue (90 deg rotated)
  ops.push('q');
  ops.push('0.09 0.32 0.60 rg');
  ops.push('BT');
  ops.push('/F1 17 Tf');
  ops.push('0 1 -1 0 32 140 Tm');
  ops.push(`(${escapePdfText(stamp)}) Tj`);
  ops.push('ET');
  ops.push('Q');

  // Academic Cobalt Blue top rule (#16529A)
  ops.push('0.09 0.32 0.60 RG');
  ops.push('1.4 w');
  ops.push('72 742 m 540 742 l S');
  ops.push('0 0 0 rg');

  let y = 716;

  // Title (centered-ish bold Times)
  const titleLines = wrapLines(spec.title, 56);
  ops.push('BT /F2 17 Tf');
  for (const line of titleLines) {
    const x = Math.max(72, Math.round(306 - line.length * 4.2));
    ops.push(`1 0 0 1 ${x} ${y} Tm (${escapePdfText(line)}) Tj`);
    y -= 22;
  }
  ops.push('ET');

  y -= 8;

  // Authors
  const authorLines = wrapLines(spec.authors.join(', '), 74);
  ops.push('BT /F1 11 Tf');
  for (const line of authorLines) {
    const x = Math.max(72, Math.round(306 - line.length * 2.75));
    ops.push(`1 0 0 1 ${x} ${y} Tm (${escapePdfText(line)}) Tj`);
    y -= 15;
  }
  ops.push('ET');

  y -= 6;
  ops.push('BT /F3 9.5 Tf 0.35 0.35 0.35 rg');
  const metaLine = `${spec.dateLabel}  |  Subjects: ${spec.categories.join('; ')}`;
  const metaX = Math.max(72, Math.round(306 - metaLine.length * 2.2));
  ops.push(`1 0 0 1 ${metaX} ${y} Tm (${escapePdfText(metaLine)}) Tj`);
  ops.push('ET 0 0 0 rg');

  y -= 28;

  // Abstract heading
  ops.push('BT /F2 11 Tf');
  ops.push(`1 0 0 1 282 ${y} Tm (Abstract) Tj`);
  ops.push('ET');
  y -= 16;

  // Abstract body
  const absLines = wrapLines(spec.abstract, 78);
  ops.push('BT /F1 10 Tf');
  for (const line of absLines) {
    if (y < 140) break;
    ops.push(`1 0 0 1 92 ${y} Tm (${escapePdfText(line)}) Tj`);
    y -= 13.5;
  }
  ops.push('ET');

  y -= 20;

  // Section 1: Introduction
  if (y > 160) {
    ops.push('BT /F2 12 Tf');
    ops.push(`1 0 0 1 72 ${y} Tm (1  Introduction) Tj`);
    ops.push('ET');
    y -= 18;

    const introParagraph =
      `This document is served directly from the Cloudflare R2 object storage backend ` +
      `for AI-RXIV identifier ${spec.id}v${spec.version} (${spec.primaryCategory}). ` +
      `It supports HTTP Range streaming (206 Partial Content), RFC 9110 If-Range validation, ` +
      `and zero-egress global distribution across Cloudflare PoPs. ` +
      (spec.comments ? `Author comments: ${spec.comments}. ` : '') +
      (spec.journalRef ? `Journal reference: ${spec.journalRef}. ` : '') +
      (spec.doi ? `DOI: ${spec.doi}.` : '');

    const introLines = wrapLines(introParagraph, 86);
    ops.push('BT /F1 10.5 Tf');
    for (const line of introLines) {
      if (y < 95) break;
      ops.push(`1 0 0 1 72 ${y} Tm (${escapePdfText(line)}) Tj`);
      y -= 14;
    }
    ops.push('ET');
  }

  // Footer
  ops.push('BT /F1 9 Tf 0.4 0.4 0.4 rg');
  ops.push(`1 0 0 1 298 44 Tm (1) Tj`);
  ops.push(`1 0 0 1 72 30 Tm (Preprint hosted on AI-RXIV Open-Access Edge Archive - ${escapePdfText(spec.id)}v${spec.version}) Tj`);
  ops.push('ET');

  const contentStream = ops.join('\n') + '\n';
  const contentBytes = encoder.encode(contentStream);

  const objects: string[] = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R /F2 5 0 R /F3 6 0 R >> >> /Contents 7 0 R >>\nendobj\n',
    '4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Times-Roman >>\nendobj\n',
    '5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Times-Bold >>\nendobj\n',
    '6 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Times-Italic >>\nendobj\n',
    `7 0 obj\n<< /Length ${contentBytes.byteLength} >>\nstream\n${contentStream}endstream\nendobj\n`,
  ];

  const header = '%PDF-1.4\n%\xE2\xE3\xCF\xD3\n';
  const chunks: Uint8Array[] = [encoder.encode(header)];
  let offset = chunks[0].byteLength;
  const offsets: number[] = [0];

  for (const obj of objects) {
    offsets.push(offset);
    const bytes = encoder.encode(obj);
    chunks.push(bytes);
    offset += bytes.byteLength;
  }

  const xrefOffset = offset;
  let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i++) {
    xref += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  const trailer =
    `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\n` +
    `startxref\n${xrefOffset}\n%%EOF\n`;

  chunks.push(encoder.encode(xref + trailer));

  const totalLen = chunks.reduce((acc, c) => acc + c.byteLength, 0);
  const out = new Uint8Array(totalLen);
  let pos = 0;
  for (const c of chunks) {
    out.set(c, pos);
    pos += c.byteLength;
  }
  return out;
}

export function generateTexSource(spec: PdfPaperSpec): Uint8Array {
  const tex = `\\documentclass[11pt]{article}
\\usepackage[utf8]{inputenc}
\\usepackage{amsmath,amssymb,hyperref}
\\title{${spec.title}}
\\author{${spec.authors.join(' \\and ')}}
\\date{${spec.dateLabel}}

\\begin{document}
\\maketitle

\\begin{abstract}
${spec.abstract}
\\end{abstract}

\\section{Introduction}
Canonical LaTeX source package for ${paperLabel(spec.id)}v${spec.version} [${spec.primaryCategory}].
${spec.comments ? `% Comments: ${spec.comments}` : ''}
${spec.doi ? `% DOI: ${spec.doi}` : ''}

\\end{document}
`;
  return new TextEncoder().encode(tex);
}
