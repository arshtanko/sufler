// Large documents ("library" attachments): files too big to send with every request.
//
// Two mechanisms replace "put the whole file into the context":
//  1. Search. The text is cut into ~1.5k-character chunks with page numbers. For every hint the
//     latest lines of the conversation are matched against the chunks (BM25, locally, in ms) and
//     the best few are added to the request verbatim.
//  2. Digest. On request, Claude reads the file part by part and writes notes focused on the goal
//     of this conversation, then merges them into one digest that stays in the briefing.
//     Scanned PDFs (no text layer) are digested from page images, split into smaller PDFs.
const fs = require('fs');
const path = require('path');

const BIG_TEXT_CHARS = 160_000; // ~50k tokens: above this a text file becomes a library doc
const BIG_PDF_PAGES = 100;
const BIG_PDF_BYTES = 20 * 1024 * 1024;
const CHUNK_CHARS = 1500;
const CHUNK_OVERLAP = 200;
const MAP_PART_CHARS = 150_000; // one digest request reads ~45k tokens of text
const SCAN_PART_BYTES = 15 * 1024 * 1024;
const SCAN_PART_MAX_PAGES = 80;
const REDUCE_BATCH_CHARS = 100_000;
const FINAL_DIGEST_CHARS = 40_000;
const EXCERPT_BUDGET_CHARS = 12_000;

const chunksPath = (dir, id) => path.join(dir, `${id}.chunks.json`);
const digestPath = (dir, id) => path.join(dir, `${id}.digest.md`);
const estTokens = (chars) => Math.round(chars / 3.2);

// ------------------------------------------------------------ chunking

function splitLong(par, max) {
  if (par.length <= max) return [par];
  const out = [];
  const sentences = par.match(/[^.!?…]+[.!?…]*\s*/g) || [par];
  let cur = '';
  for (const s of sentences) {
    if (cur && cur.length + s.length > max) {
      out.push(cur);
      cur = '';
    }
    if (s.length > max) {
      for (let i = 0; i < s.length; i += max) out.push(s.slice(i, i + max));
    } else cur += s;
  }
  if (cur) out.push(cur);
  return out;
}

/** pages: [{ num: number|null, text }] → [{ text, page, pageEnd }] */
function chunkPages(pages) {
  const pars = [];
  for (const p of pages) {
    for (const raw of p.text.split(/\n\s*\n|\n(?=\s*[-•*\d]+[.)]?\s)/)) {
      const t = raw.replace(/\s+/g, ' ').trim();
      if (t) for (const piece of splitLong(t, CHUNK_CHARS)) pars.push({ text: piece, page: p.num });
    }
  }
  const chunks = [];
  let cur = null;
  for (const par of pars) {
    if (cur && cur.text.length + par.text.length + 1 > CHUNK_CHARS) {
      chunks.push(cur);
      // Repeat the end of the previous chunk so a fact split across the border is still findable.
      const tail = cur.text.slice(-CHUNK_OVERLAP);
      const prefix = `…${tail.slice(tail.indexOf(' ') + 1)}`;
      cur = { text: prefix, overlap: prefix.length, page: cur.pageEnd, pageEnd: cur.pageEnd };
    }
    if (!cur) cur = { text: '', page: par.page, pageEnd: par.page };
    cur.text += (cur.text ? '\n' : '') + par.text;
    cur.pageEnd = par.page;
  }
  if (cur?.text) chunks.push(cur);
  return chunks;
}

// ------------------------------------------------------------ import

function libraryDoc({ id, name, source, chars, pages = null, chunks, dir, extra = {} }) {
  fs.writeFileSync(chunksPath(dir, id), JSON.stringify(chunks));
  return {
    id, name, kind: 'library', source, pages, chars,
    tokens: estTokens(chars), chunkCount: chunks.length, digestChars: 0, ...extra,
  };
}

function fromText(id, name, text, dir) {
  return libraryDoc({ id, name, source: 'text', chars: text.length, chunks: chunkPages([{ num: null, text }]), dir });
}

/** A big PDF: text layer → chunks; little or no text → treated as a scan (digest from page images). */
async function fromPdf(id, name, src, size, pages, dir) {
  const { PDFParse } = require('pdf-parse');
  const parser = new PDFParse({ data: fs.readFileSync(src) });
  let pageTexts = [];
  try {
    pageTexts = (await parser.getText()).pages.map((p) => ({ num: p.num, text: p.text || '' }));
  } finally {
    await parser.destroy();
  }
  const chars = pageTexts.reduce((n, p) => n + p.text.trim().length, 0);
  const scanned = chars / Math.max(1, pages) < 200;
  const file = `${id}.pdf`;
  fs.copyFileSync(src, path.join(dir, file)); // kept for digests from page images
  return libraryDoc({
    id, name, source: scanned ? 'scan' : 'pdf', pages, dir,
    chars: scanned ? pages * 2500 : chars, // a scanned page costs roughly this many tokens×3.2 to read
    chunks: scanned ? [] : chunkPages(pageTexts),
    extra: { file, mediaType: 'application/pdf', size },
  });
}

function loadChunks(dir, doc) {
  try {
    return JSON.parse(fs.readFileSync(chunksPath(dir, doc.id), 'utf8'));
  } catch {
    return [];
  }
}

function readDigest(dir, doc) {
  try {
    return fs.readFileSync(digestPath(dir, doc.id), 'utf8');
  } catch {
    return '';
  }
}

/** Copy of the brief with each library doc's digest text attached (for prompts). */
function hydrate(dir, brief) {
  if (!brief) return brief;
  return { ...brief, docs: (brief.docs || []).map((d) => (d.kind === 'library' ? { ...d, digest: readDigest(dir, d) } : d)) };
}

// ------------------------------------------------------------ search (BM25)

const STOP = new Set(
  ('и в во не что он на я с со как а то все она так его но да ты к у же вы за бы по только ее мне было вот от меня еще нет о из ему ' +
    'теперь когда даже ну вдруг ли если уже или ни быть был него до вас нибудь опять уж вам ведь там потом себя ничего ей может они ' +
    'тут где есть надо ней для мы тебя их чем была сам чтоб без будто чего раз тоже себе под будет ж тогда кто этот того потому этого ' +
    'какой совсем ним здесь этом один почти мой тем чтобы нее сейчас были куда зачем всех никогда можно при наконец два об другой хоть ' +
    'после над больше тот через эти нас про всего них какая много разве три эту моя впрочем хорошо свою этой перед иногда лучше чуть ' +
    'том нельзя такой им более всегда конечно всю между это вообще скажите расскажите давайте пожалуйста ага угу так вот ' +
    'the a an and or of to in on for is are was were be been it this that with as at by from you we they he she i my your our ' +
    'what how why when where which who can could would should do does did have has had not no yes so if then than there here about ' +
    'please tell me us')
    .split(/\s+/)
);

function stem(w) {
  if (/^\d/.test(w)) return w;
  return w.length > 6 ? w.slice(0, 6) : w; // prefix truncation: cheap and effective for Russian inflection
}

function terms(text) {
  return (String(text).toLowerCase().replace(/ё/g, 'е').match(/[\p{L}\p{N}]+/gu) || [])
    .filter((w) => w.length > 1 && !STOP.has(w))
    .map(stem);
}

class Index {
  constructor(dir, docs) {
    this.items = [];
    this.df = new Map();
    for (const doc of (docs || []).filter((d) => d.kind === 'library')) {
      for (const c of loadChunks(dir, doc)) {
        const tf = new Map();
        const t = terms(c.text);
        for (const w of t) tf.set(w, (tf.get(w) || 0) + 1);
        for (const w of tf.keys()) this.df.set(w, (this.df.get(w) || 0) + 1);
        this.items.push({ doc: doc.name, page: c.page, pageEnd: c.pageEnd, text: c.text, tf, len: t.length });
      }
    }
    this.avg = this.items.reduce((n, i) => n + i.len, 0) / Math.max(1, this.items.length);
  }

  get size() {
    return this.items.length;
  }

  search(query, budget = EXCERPT_BUDGET_CHARS) {
    if (!this.items.length) return [];
    const q = [...new Set(terms(query))];
    if (q.length < 2) return [];
    const N = this.items.length;
    const k1 = 1.2;
    const b = 0.75;
    const scored = [];
    for (const it of this.items) {
      let s = 0;
      for (const w of q) {
        const f = it.tf.get(w);
        if (!f) continue;
        const n = this.df.get(w);
        const idf = Math.log(1 + (N - n + 0.5) / (n + 0.5));
        s += idf * ((f * (k1 + 1)) / (f + k1 * (1 - b + (b * it.len) / this.avg)));
      }
      if (s > 0) scored.push([s, it]);
    }
    scored.sort((a, b2) => b2[0] - a[0]);
    const best = scored[0]?.[0] || 0;
    if (best < 2) return []; // nothing clearly relevant
    const out = [];
    let used = 0;
    for (const [s, it] of scored) {
      if (s < best * 0.35 || used + it.text.length > budget) break;
      out.push({ doc: it.doc, page: it.page, pageEnd: it.pageEnd, text: it.text });
      used += it.text.length;
    }
    return out;
  }
}

// ------------------------------------------------------------ digest (map → reduce)

async function parts(dir, doc) {
  if (doc.source !== 'scan') {
    const chunks = loadChunks(dir, doc);
    const out = [];
    let cur = null;
    for (const c of chunks) {
      const text = c.text.slice(c.overlap || 0).trim(); // parts are read in order, so drop the repeated overlap
      if (cur && cur.text.length + text.length > MAP_PART_CHARS) {
        out.push(cur);
        cur = null;
      }
      if (!cur) cur = { text: '', from: c.page, to: c.page };
      if (c.page && c.page !== cur.to) cur.text += `\n[с. ${c.page}]\n`;
      else if (c.page && !cur.text) cur.text += `[с. ${c.page}]\n`;
      cur.text += `${text}\n`;
      cur.to = c.pageEnd ?? cur.to;
    }
    if (cur) out.push(cur);
    return out.map((p, i) => ({
      label: p.from ? `стр. ${p.from}–${p.to}` : `часть ${i + 1}`,
      blocks: [{ type: 'text', text: `<document name="${doc.name}" part="${i + 1}/${out.length}">\n${p.text}\n</document>` }],
    }));
  }

  // Scanned PDF: smaller PDFs of consecutive pages, read by Claude as images.
  const { PDFDocument } = require('pdf-lib');
  const src = await PDFDocument.load(fs.readFileSync(path.join(dir, doc.file)), { ignoreEncryption: true });
  const total = src.getPageCount();
  const perPart = Math.max(1, Math.min(SCAN_PART_MAX_PAGES, Math.floor(SCAN_PART_BYTES / Math.max(1, doc.size / total))));
  const out = [];
  for (let start = 0; start < total; start += perPart) {
    const end = Math.min(total, start + perPart);
    const part = await PDFDocument.create();
    const pages = await part.copyPages(src, Array.from({ length: end - start }, (_, k) => start + k));
    pages.forEach((p) => part.addPage(p));
    const data = Buffer.from(await part.save()).toString('base64');
    out.push({
      label: `стр. ${start + 1}–${end}`,
      blocks: [{ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data }, title: `${doc.name}, стр. ${start + 1}–${end}` }],
    });
  }
  return out;
}

const MAP_SYSTEM =
  'You condense a long document so that a real-time conversation copilot can use it. Keep everything that could ' +
  'matter in the conversation described in the briefing: concrete facts, numbers, prices, dates, names, definitions, ' +
  'obligations, conditions, risks, decisions and short exact quotes worth repeating. Drop boilerplate. Cite pages as ' +
  '[с. N] when the text shows them. Write in the language of the document. Dense bullet points, no preamble.';

function briefFocus(brief) {
  const f = (label, v) => (v && v.trim() ? `${label}: ${v.trim()}` : '');
  return [
    f('Разговор', brief.title),
    f('Цель', brief.goal),
    f('Собеседник', brief.them),
    f('Что важно донести', brief.keyPoints),
    f('Трудные вопросы', brief.objections),
  ].filter(Boolean).join('\n').slice(0, 6000) || 'Цель не указана — сохраняйте все ключевые факты.';
}

async function pool(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        results[i] = await fn(items[i], i);
      }
    })
  );
  return results;
}

/**
 * Build the digest. ask(system, content) must resolve with the model's text; it is supplied by the
 * caller so this module stays independent of the backend (API key or Claude Code).
 */
async function buildDigest({ dir, doc, brief, ask, concurrency = 3, onProgress, isCancelled }) {
  const focus = `<briefing>\n${briefFocus(brief)}\n</briefing>`;
  const list = await parts(dir, doc);
  let done = 0;
  onProgress?.({ stage: 'map', done, total: list.length });

  let notes = await pool(list, concurrency, async (p) => {
    if (isCancelled()) throw Object.assign(new Error('aborted'), { aborted: true });
    const text = await ask(MAP_SYSTEM, [
      { type: 'text', text: focus },
      ...p.blocks,
      { type: 'text', text: `Законспектируй эту часть документа (${p.label}) под цель разговора. Не больше 1500 слов.` },
    ]);
    onProgress?.({ stage: 'map', done: ++done, total: list.length });
    return `### ${p.label}\n${text.trim()}`;
  });

  // Merge until the digest is small enough to sit in every request.
  let round = 0;
  while (notes.length > 1 || notes.join('\n\n').length > FINAL_DIGEST_CHARS) {
    if (isCancelled()) throw Object.assign(new Error('aborted'), { aborted: true });
    const batches = [];
    let cur = [];
    for (const n of notes) {
      if (cur.length && cur.join('\n\n').length + n.length > REDUCE_BATCH_CHARS) {
        batches.push(cur);
        cur = [];
      }
      cur.push(n);
    }
    if (cur.length) batches.push(cur);
    const last = batches.length === 1;
    onProgress?.({ stage: 'reduce', done: 0, total: batches.length, round: ++round });
    notes = await pool(batches, concurrency, (batch) =>
      ask(MAP_SYSTEM, [
        { type: 'text', text: focus },
        { type: 'text', text: `<notes document="${doc.name}">\n${batch.join('\n\n')}\n</notes>` },
        {
          type: 'text',
          text: last
            ? 'Сведи эти конспекты частей в один итоговый конспект документа: сначала 5–7 строк «о чём документ и что в нём главное для этого разговора», затем тематические разделы. Убери повторы, сохрани цифры и ссылки на страницы. Не больше 4000 слов.'
            : 'Объедини эти конспекты частей в один, убери повторы, сохрани цифры и ссылки на страницы. Не больше 2500 слов.',
        },
      ])
    );
    if (round > 4) break; // safety net
  }
  const digest = notes.join('\n\n').trim();
  fs.writeFileSync(digestPath(dir, doc.id), digest);
  return digest;
}

module.exports = {
  BIG_TEXT_CHARS,
  BIG_PDF_PAGES,
  BIG_PDF_BYTES,
  fromText,
  fromPdf,
  hydrate,
  readDigest,
  buildDigest,
  Index,
  terms,
};
