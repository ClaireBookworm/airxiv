// Recognize the legacy archive template before replacing or editing any bytes.
import { Buffer } from 'node:buffer';
import { inflateSync } from 'node:zlib';
import { PDFDocument, PDFName, PDFRawStream } from 'pdf-lib';
import { validatePdfBuffer } from './pdf-validate.ts';

function pageStream(doc: PDFDocument, index: number) {
  const page = doc.getPage(index);
  const stream = page.node.Contents();
  if (!(stream instanceof PDFRawStream) || stream.dict.get(PDFName.of('Filter'))?.toString() !== '/FlateDecode') {
    throw new Error('Unexpected archival stream');
  }
  const text = inflateSync(stream.contents, { maxOutputLength: 256 * 1024 }).toString('latin1');
  return { stream, text };
}

async function readArchivalPage(bytes: Uint8Array, id: string, maxPages = 1) {
  const doc = await PDFDocument.load(bytes, { updateMetadata: false });
  if (doc.getProducer() !== 'AI-RXIV Archival PDF Engine' || doc.getPageCount() > maxPages) {
    throw new Error('Not a matching AI-RXIV archival PDF');
  }
  const { stream, text } = pageStream(doc, 0);
  const marker = 'AI-RXIV ARCHIVAL PREPRINT  |  arXiv:' + id + 'v1 ';
  const byline = /^BT \/F3 10\.5 Tf [\d.]+ [\d.]+ Td \(/m.exec(text);
  if (!text.includes(marker) || !byline) throw new Error('Unrecognized title page');
  return { doc, stream, text, byline };
}

// The abstract or archival notice can spill onto additional pages. Check every
// footer so an appended manuscript cannot qualify as a disposable cover sheet.
export async function isSciScapePlaceholder(bytes: Uint8Array, id: string, digest: string) {
  try {
    const { doc, text } = await readArchivalPage(bytes, id, 16);
    const count = doc.getPageCount();
    for (let i = 0; i < count; i++) {
      const page = i === 0 ? text : pageStream(doc, i).text;
      if (i && !page.includes(`(AI-RXIV:${id}v1  --  `)) return false;
      const footer = `BT /F1 8 Tf 56 34 Td (https://sciscape.io/p/${digest}) Tj ET\n` +
        `BT /F1 8 Tf 501 34 Td (Page ${i + 1} of ${count}) Tj ET`;
      if (!page.trimEnd().endsWith(footer)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

export async function repairArchivalPdf(bytes: Uint8Array, id: string, model: string) {
  const { doc, stream, text, byline } = await readArchivalPage(bytes, id);
  const author = doc.getAuthor();
  if (!author || !(author === model || author.startsWith(model + ', '))) {
    throw new Error('Unexpected archival author');
  }
  const start = byline.index + byline[0].length;
  const prefix = author === model ? model : model + ', ';
  if (!text.startsWith(prefix, start) || (author === model && !text.startsWith(') Tj ET', start + prefix.length))) {
    throw new Error('Byline does not match the document author');
  }
  const corrected = text.slice(0, start) + text.slice(start + prefix.length);
  // Replace the original stream at its own reference so no old text stream remains.
  const ref = doc.context.getObjectRef(stream);
  if (!ref) throw new Error('Missing page stream reference');
  doc.context.assign(ref, doc.context.flateStream(Buffer.from(corrected, 'latin1')));
  doc.setAuthor(author.slice(prefix.length));
  const data = await doc.save({ useObjectStreams: false });
  const result = await validatePdfBuffer(data);
  if (!result.valid || result.pageCount !== 1) throw new Error('Invalid corrected PDF');
  return data;
}
