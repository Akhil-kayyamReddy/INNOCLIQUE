// Text extraction for uploaded resumes and job descriptions.
// The file type comes from the bytes, not the name: PDF ("%PDF-"), Word .docx
// (a zip holding word/document.xml) or UTF-8 plain text. PDFs go through
// unpdf (pdf.js); .docx is unzipped with node:zlib, so no other parser is needed.
import zlib from 'node:zlib';
import { extractText as pdfText, getDocumentProxy } from 'unpdf';

export const MAX_UPLOAD_BYTES = 5 * 1024 * 1024;
const MAX_TEXT = 100_000;

export const KINDS = {
  png: { mime: 'image/png', label: 'PNG' },
  jpeg: { mime: 'image/jpeg', label: 'JPEG' },
  pdf: { mime: 'application/pdf', label: 'PDF' },
  docx: { mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', label: 'Word' },
  txt: { mime: 'text/plain; charset=utf-8', label: 'Text' }
};

/** Classifies an upload by its content; null when it is none of the supported kinds. */
export function sniff(buf, fileName = '') {
  if (!buf?.length) return null;
  if (buf.subarray(0, 5).toString('latin1') === '%PDF-') return 'pdf';
  if (buf.length >= 4 && buf.readUInt32LE(0) === 0x04034b50) return zipEntry(buf, 'word/document.xml') ? 'docx' : null;
  if (/\.(txt|md|text)$/i.test(fileName) && !buf.includes(0)) {
    try { new TextDecoder('utf-8', { fatal: true }).decode(buf); return 'txt'; } catch { return null; }
  }
  return null;
}

/** Reads one entry out of a zip archive (stored or deflated); null if absent or unreadable. */
function zipEntry(buf, wanted) {
  try { return readZipEntry(buf, wanted); } catch { return null; } // malformed archive: out-of-range reads
}

function readZipEntry(buf, wanted) {
  // End-of-central-directory record: last 22 bytes plus up to 64 KiB of comment.
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 0xffff); i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) return null;
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  for (let n = 0; n < count && p + 46 <= buf.length; n += 1) {
    if (buf.readUInt32LE(p) !== 0x02014b50) return null;
    const method = buf.readUInt16LE(p + 10);
    const compressed = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString('utf8');
    if (name === wanted) {
      if (local + 30 > buf.length || buf.readUInt32LE(local) !== 0x04034b50) return null;
      const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
      const data = buf.subarray(start, start + compressed);
      try {
        if (method === 0) return data;
        // maxOutputLength guards against zip bombs.
        if (method === 8) return zlib.inflateRawSync(data, { maxOutputLength: 20 * 1024 * 1024 });
      } catch { return null; }
      return null;
    }
    p += 46 + nameLen + extraLen + commentLen;
  }
  return null;
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const decodeXml = (s) => s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
  if (e[0] === '#') {
    const code = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : '';
  }
  return ENTITIES[e.toLowerCase()] ?? m;
});

function docxText(buf) {
  const xml = zipEntry(buf, 'word/document.xml')?.toString('utf8') || '';
  return decodeXml(xml
    .replace(/<w:tab\/>/g, '\t')
    .replace(/<w:(br|cr)\/>/g, '\n')
    .replace(/<\/w:p>/g, '\n')
    .replace(/<[^>]+>/g, ''));
}

export const tidy = (s) => s.replace(/\r\n?/g, '\n').replace(/[ \t\f\v]+/g, ' ').replace(/ *\n */g, '\n').replace(/\n{3,}/g, '\n\n').trim().slice(0, MAX_TEXT);

/** Plain text of a supported upload. Throws (with a user-facing message) when it cannot be read. */
export async function extractText(buf, kind) {
  try {
    if (kind === 'pdf') {
      const pdf = await getDocumentProxy(new Uint8Array(buf), { verbosity: 0 });
      const { text } = await pdfText(pdf, { mergePages: true });
      return tidy(text || '');
    }
    if (kind === 'docx') return tidy(docxText(buf));
    if (kind === 'txt') return tidy(buf.toString('utf8'));
  } catch {
    throw new Error('We could not read that file. Check that it opens on your computer and try again.');
  }
  return '';
}

/** First plausible title line of a job description (for pre-filling the Create Job form). */
export function guessTitle(text) {
  const line = String(text).split('\n').map((l) => l.replace(/^(job title|position|role)\s*[:\-–]\s*/i, '').trim())
    .find((l) => l.length >= 3 && l.length <= 80 && !/[.:]$/.test(l));
  return line || '';
}
