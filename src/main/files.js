// Importing files attached to a briefing.
//
// Claude reads three kinds of input natively, and each attachment becomes one of them:
//   pdf   — sent to Claude as a PDF document (it sees text *and* page images: scans, tables, charts)
//   image — sent as an image (JPEG, PNG, GIF, WebP; HEIC/TIFF/BMP are converted to JPEG)
//   text  — any file that decodes as text (code, CSV, JSON, subtitles, logs…), plus DOCX/DOC/RTF/ODT
//           converted to text locally, since the API does not read Office formats itself
// PDFs and images are copied into the app's attachments folder; text is stored inline in the briefing.
// Files too big for every request (long texts, PDFs over 100 pages / 20 MB) become "library" docs: see library.js.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const library = require('./library');

const MAX_PDF_BYTES = 500 * 1024 * 1024;
const MAX_IMAGE_EDGE = 2576; // high-resolution vision limit on current models
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const PDF_TOKENS_PER_PAGE = 2000; // rough: page text + page image

const NATIVE_IMAGES = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' };
const CONVERTIBLE_IMAGES = new Set(['.heic', '.heif', '.tif', '.tiff', '.bmp', '.avif']);
const TEXTUTIL = new Set(['.doc', '.rtf', '.odt', '.wordml', '.webarchive']); // macOS built-in converter
const OFFICE_UNSUPPORTED = new Set(['.xlsx', '.xls', '.pptx', '.ppt', '.key', '.numbers', '.pages']);

const imageTokens = (w, h) => Math.min(4784, Math.ceil((w * h) / 750));

function sniff(buf) {
  if (buf.subarray(0, 5).toString('latin1') === '%PDF-') return 'pdf';
  if (buf[0] === 0x89 && buf.subarray(1, 4).toString('latin1') === 'PNG') return '.png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return '.jpg';
  if (buf.subarray(0, 4).toString('latin1') === 'GIF8') return '.gif';
  if (buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WEBP') return '.webp';
  return null;
}

function decodeText(buf) {
  if (buf.subarray(0, 65536).includes(0)) return null; // binary
  let text = new TextDecoder('utf-8').decode(buf);
  const bad = (s) => (s.match(/�/g) || []).length / Math.max(1, s.length);
  if (bad(text) > 0.002) {
    const cp1251 = new TextDecoder('windows-1251').decode(buf); // old Russian Windows files
    if (bad(cp1251) < bad(text)) text = cp1251;
  }
  return bad(text) > 0.01 ? null : text.replace(/^﻿/, '');
}

function cleanText(text) {
  return text.replace(/\r\n?/g, '\n').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

function textutil(src) {
  return new Promise((resolve, reject) =>
    execFile('textutil', ['-convert', 'txt', '-stdout', src], { maxBuffer: 64 * 1024 * 1024 }, (err, out) =>
      err ? reject(err) : resolve(out.toString('utf8'))
    )
  );
}

// macOS built-in image converter: HEIC (iPhone photos), TIFF, BMP… → JPEG.
function sipsToJpeg(src, out) {
  return new Promise((resolve, reject) =>
    execFile('sips', ['-s', 'format', 'jpeg', '-s', 'formatOptions', '90', src, '--out', out], { timeout: 30000 }, (err) =>
      err ? reject(err) : resolve(out)
    )
  );
}

function textDoc(id, name, raw, destDir) {
  const text = cleanText(raw);
  if (!text) throw new Error(`В файле «${name}» нет текста.`);
  if (text.length > library.BIG_TEXT_CHARS) return library.fromText(id, name, text, destDir);
  return { id, name, kind: 'text', text, chars: text.length, tokens: Math.round(text.length / 3.2) };
}

async function importPdf(id, name, src, size, destDir) {
  if (size > MAX_PDF_BYTES) throw new Error(`«${name}» больше 500 МБ.`);
  const { PDFParse } = require('pdf-parse');
  const parser = new PDFParse({ data: fs.readFileSync(src) });
  let pages;
  try {
    pages = (await parser.getInfo()).total;
  } catch {
    throw new Error(`«${name}» не открывается — возможно, PDF защищён паролем или повреждён.`);
  } finally {
    await parser.destroy();
  }
  if (pages > library.BIG_PDF_PAGES || size > library.BIG_PDF_BYTES) return library.fromPdf(id, name, src, size, pages, destDir);
  const file = `${id}.pdf`;
  fs.copyFileSync(src, path.join(destDir, file));
  return { id, name, kind: 'pdf', mediaType: 'application/pdf', file, size, pages, tokens: pages * PDF_TOKENS_PER_PAGE };
}

function importImage(id, name, src, ext, size, destDir) {
  const { nativeImage } = require('electron');
  const img = nativeImage.createFromPath(src);
  const native = NATIVE_IMAGES[ext];

  if (img.isEmpty()) {
    // GIF/WebP that this OS can't decode are still fine for Claude as-is.
    if (!native || size > MAX_IMAGE_BYTES) throw new Error(`Не удалось открыть картинку «${name}».`);
    const file = `${id}${ext}`;
    fs.copyFileSync(src, path.join(destDir, file));
    return { id, name, kind: 'image', mediaType: native, file, size, tokens: 1600 };
  }

  let { width, height } = img.getSize();
  const tooBig = Math.max(width, height) > MAX_IMAGE_EDGE;
  if (native && !tooBig && size <= MAX_IMAGE_BYTES) {
    const file = `${id}${ext === '.jpeg' ? '.jpg' : ext}`;
    fs.copyFileSync(src, path.join(destDir, file));
    return { id, name, kind: 'image', mediaType: native, file, size, width, height, tokens: imageTokens(width, height) };
  }

  // Convert (HEIC, TIFF…) and/or shrink to the model's resolution limit.
  let out = img;
  if (tooBig) {
    const scale = MAX_IMAGE_EDGE / Math.max(width, height);
    out = img.resize({ width: Math.round(width * scale), height: Math.round(height * scale), quality: 'best' });
    ({ width, height } = out.getSize());
  }
  // Keep PNG (sharp text in screenshots) when it fits; otherwise JPEG.
  let bytes = null;
  let mediaType = 'image/jpeg';
  if (ext === '.png') {
    const png = out.toPNG();
    if (png.length <= MAX_IMAGE_BYTES) {
      bytes = png;
      mediaType = 'image/png';
    }
  }
  if (!bytes) bytes = out.toJPEG(88);
  const file = `${id}${mediaType === 'image/png' ? '.png' : '.jpg'}`;
  fs.writeFileSync(path.join(destDir, file), bytes);
  return { id, name, kind: 'image', mediaType, file, size: bytes.length, width, height, tokens: imageTokens(width, height) };
}

async function importFile(src, destDir) {
  const name = path.basename(src);
  const ext = path.extname(src).toLowerCase();
  const id = crypto.randomUUID();
  const stat = fs.statSync(src);
  if (stat.isDirectory()) throw new Error(`«${name}» — это папка. Выберите файлы внутри неё.`);

  const head = Buffer.alloc(Math.min(16, stat.size));
  const fd = fs.openSync(src, 'r');
  fs.readSync(fd, head, 0, head.length, 0);
  fs.closeSync(fd);
  const magic = sniff(head);

  if (magic === 'pdf' || ext === '.pdf') return importPdf(id, name, src, stat.size, destDir);
  if (!magic && CONVERTIBLE_IMAGES.has(ext)) {
    if (process.platform !== 'darwin') throw new Error(`«${name}»: сохраните картинку как JPEG или PNG.`);
    const tmp = path.join(destDir, `${id}.convert.jpg`);
    try {
      await sipsToJpeg(src, tmp);
      return importImage(id, name, tmp, '.jpg', fs.statSync(tmp).size, destDir);
    } catch (err) {
      throw new Error(`Не удалось открыть картинку «${name}»: ${err.message}`);
    } finally {
      fs.rm(tmp, { force: true }, () => {});
    }
  }
  if (magic || NATIVE_IMAGES[ext]) {
    return importImage(id, name, src, magic && magic !== 'pdf' ? magic : ext, stat.size, destDir);
  }
  if (ext === '.docx') {
    const mammoth = require('mammoth');
    return textDoc(id, name, (await mammoth.extractRawText({ path: src })).value, destDir);
  }
  if (TEXTUTIL.has(ext) && process.platform === 'darwin') return textDoc(id, name, await textutil(src), destDir);
  if (OFFICE_UNSUPPORTED.has(ext)) {
    throw new Error(`«${name}»: Claude не читает ${ext.slice(1).toUpperCase()} напрямую. Сохраните как PDF (Файл → Экспорт) и добавьте его.`);
  }
  if (stat.size > 200 * 1024 * 1024) throw new Error(`«${name}» больше 200 МБ — для текстового файла это слишком много.`);

  const text = decodeText(fs.readFileSync(src));
  if (text === null) {
    throw new Error(`«${name}» — двоичный файл, Claude его не прочитает. Подойдут PDF, картинки, DOCX и любые текстовые файлы.`);
  }
  const plain = ext === '.html' || ext === '.htm'
    ? text.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, '').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ')
    : text;
  return textDoc(id, name, plain, destDir);
}

module.exports = { importFile };
