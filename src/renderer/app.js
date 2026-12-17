/* Main window: briefings (pre-call context), history, settings. */
// `api` is the global exposed by preload.js (contextBridge); redeclaring it would throw.
const esc = (s) => window.md.esc(String(s ?? ''));
const $ = (sel, root = document) => root.querySelector(sel);

const FIELDS = [
  { key: 'goal', label: 'Цель разговора', rows: 2, hint: 'Чего вы хотите добиться? Например: получить оффер от 350 тыс., договориться о пилоте до конца квартала.' },
  { key: 'me', label: 'Обо мне', rows: 6, hint: 'Роль, опыт, достижения с цифрами — или просто вставьте резюме целиком.' },
  { key: 'them', label: 'Собеседник / компания', rows: 4, hint: 'Кто будет на звонке и какая у них роль, что известно о компании, продукте, их задачах.' },
  { key: 'keyPoints', label: 'Что важно донести', rows: 4, hint: 'Главные тезисы и аргументы, которые нужно успеть сказать.' },
  { key: 'questions', label: 'Мои вопросы', rows: 3, hint: 'Что вы хотите узнать у собеседника.' },
  { key: 'objections', label: 'Трудные вопросы и мои ответы', rows: 4, hint: '«Почему уходите?» → …\n«Это дорого» → …\nГраницы: ниже чего не соглашаться.' },
  { key: 'notes', label: 'Заметки', rows: 3, hint: 'Всё остальное: прошлые договорённости, цифры, имена, ссылки.' },
];

const LANGS = { auto: 'Язык подсказок: как в разговоре', ru: 'Подсказки на русском', en: 'Подсказки на английском' };

const state = {
  meta: null,
  settings: null,
  keys: null,
  cc: null, // Claude Code CLI status: { installed, path, loggedIn, authMethod, subscription }
  briefs: [],
  sessions: [],
  view: { type: 'welcome' },
  brief: null,
  saveTimer: null,
  prep: null, // { jobId, text, briefId }
  summaries: {}, // sessionId -> { text, error, running }
  digests: {}, // docId -> { stage, done, total } while a digest is being built
  digestOpen: {}, // docId -> digest text shown under the doc
};

// ------------------------------------------------------------ helpers

function fmtDate(ts) {
  return new Date(ts).toLocaleString('ru-RU', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
}

function fmtDuration(ms) {
  const m = Math.round(ms / 60000);
  if (m < 1) return 'меньше минуты';
  if (m < 60) return `${m} мин`;
  return `${Math.floor(m / 60)} ч ${m % 60} мин`;
}

function plural(n, [one, few, many]) {
  const m10 = n % 10;
  const m100 = n % 100;
  const word = m10 === 1 && m100 !== 11 ? one : m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14) ? few : many;
  return `${n} ${word}`;
}

function fmtClock(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}

const MAX_IMAGES = 20;
const MAX_PDF_PAGES = 600;

function docTokens(d) {
  return d.tokens ?? Math.round((d.chars || (d.text || '').length) / 3.2);
}

// What a doc adds to every request: large docs contribute only their digest (excerpts vary per hint).
function docContextTokens(d) {
  return d.kind === 'library' ? Math.round((d.digestChars || 0) / 3.2) : docTokens(d);
}

function briefTokens(b) {
  let chars = (b.prep || '').length + (b.title || '').length;
  for (const f of FIELDS) chars += (b[f.key] || '').length;
  return Math.round(chars / 3.2) + (b.docs || []).reduce((n, d) => n + docContextTokens(d), 0);
}

function tokensLabel(t) {
  if (t < 1000) return `≈ ${t} токенов`;
  return `≈ ${(t / 1000).toFixed(t < 10000 ? 1 : 0)} тыс. токенов`;
}

function docMeta(d) {
  if (d.kind === 'library') {
    return `${d.pages ? `${d.pages} стр. · ` : ''}${tokensLabel(docTokens(d))}${d.source === 'scan' ? ' · скан' : ''} — целиком не влезает`;
  }
  if (d.kind === 'pdf') return `${d.pages} стр. · ${tokensLabel(docTokens(d))}`;
  if (d.kind === 'image') return `${d.width ? `${d.width}×${d.height} · ` : ''}${tokensLabel(docTokens(d))}`;
  return `текст · ${tokensLabel(docTokens(d))}${d.truncated ? ' · обрезан до 400 тыс. символов' : ''}`;
}

function docBadge(d) {
  if (d.kind === 'pdf' || (d.kind === 'library' && d.source !== 'text')) return 'PDF';
  if (d.kind === 'image') return 'IMG';
  return (d.name.includes('.') ? d.name.split('.').pop() : 'txt').slice(0, 4).toUpperCase();
}

const usesClaudeCode = () => state.settings?.backend === 'claude-code';

function modelProblem() {
  if (!usesClaudeCode()) return state.keys?.anthropic ? null : 'Добавьте ключ Anthropic в настройках или переключитесь на подписку Claude Code.';
  const c = state.cc;
  if (!c) return null; // still checking
  if (!c.installed) return 'Claude Code не найден. Установите его или укажите путь в настройках.';
  if (!c.loggedIn) return 'Claude Code не авторизован: выполните `claude` в терминале и войдите через /login.';
  return null;
}

async function refreshClaudeCode() {
  if (!usesClaudeCode()) return;
  try {
    state.cc = await api.claudeCodeStatus();
  } catch (err) {
    state.cc = { installed: false, error: err.message };
  }
  renderSidebar();
}

function toast(text, level = 'info') {
  const el = document.createElement('div');
  el.className = `toast ${level}`;
  el.textContent = text;
  document.body.appendChild(el);
  requestAnimationFrame(() => el.classList.add('show'));
  setTimeout(() => {
    el.classList.remove('show');
    setTimeout(() => el.remove(), 300);
  }, 3800);
}

// ------------------------------------------------------------ sidebar

async function refreshLists() {
  [state.briefs, state.sessions] = await Promise.all([api.listBriefs(), api.listSessions()]);
  renderSidebar();
}

function renderSidebar() {
  const bl = $('#brief-list');
  bl.innerHTML = state.briefs.length
    ? state.briefs
        .map(
          (b) => `<a class="nav-item ${state.view.type === 'brief' && state.view.id === b.id ? 'active' : ''}" data-brief="${b.id}">
            <span class="nav-title">${esc(b.title || 'Без названия')}</span>
            <span class="nav-sub">${esc(state.meta.types[b.type] || '')}</span></a>`
        )
        .join('')
    : '<div class="nav-empty">Пока нет брифингов</div>';

  const sl = $('#session-list');
  sl.innerHTML = state.sessions.length
    ? state.sessions
        .slice(0, 30)
        .map(
          (s) => `<a class="nav-item ${state.view.type === 'session' && state.view.id === s.id ? 'active' : ''}" data-session="${s.id}">
            <span class="nav-title">${esc(s.title || 'Разговор')}</span>
            <span class="nav-sub">${fmtDate(s.startedAt)}${s.endedAt ? ' · ' + fmtDuration(s.endedAt - s.startedAt) : ''}</span></a>`
        )
        .join('')
    : '<div class="nav-empty">Разговоров ещё не было</div>';

  const warn = $('#key-warning');
  const problems = [];
  if (usesClaudeCode()) {
    if (state.cc && !state.cc.installed) problems.push('Claude Code не найден');
    else if (state.cc && !state.cc.loggedIn) problems.push('Claude Code: нужен вход');
  } else if (!state.keys.anthropic) problems.push('нужен ключ Anthropic');
  if (!state.keys.deepgram) problems.push('нужен ключ Deepgram');
  warn.classList.toggle('hidden', !problems.length);
  warn.innerHTML = problems.length ? `${esc(problems.join(', '))} — <a data-action="settings">настроить</a>` : '';
  $('#open-settings').classList.toggle('active', state.view.type === 'settings');
}

document.addEventListener('click', (e) => {
  const brief = e.target.closest('[data-brief]');
  if (brief) return openBrief(brief.dataset.brief);
  const sess = e.target.closest('[data-session]');
  if (sess) return openSession(sess.dataset.session);
  const action = e.target.closest('[data-action]')?.dataset.action;
  if (action === 'new') return newBrief();
  if (action === 'settings') return openSettings();
});
$('#new-brief').addEventListener('click', () => newBrief());
$('#open-settings').addEventListener('click', () => openSettings());

// ------------------------------------------------------------ briefs

async function flushSave() {
  if (!state.saveTimer || !state.brief) return;
  clearTimeout(state.saveTimer);
  state.saveTimer = null;
  const saved = await api.saveBrief(state.brief);
  state.brief.updatedAt = saved.updatedAt;
  const status = $('#save-status');
  if (status) status.textContent = 'Сохранено';
  await refreshLists();
}

function scheduleSave() {
  clearTimeout(state.saveTimer);
  const status = $('#save-status');
  if (status) status.textContent = 'Сохраняю…';
  state.saveTimer = setTimeout(flushSave, 500);
  updateTokenBadge();
}

async function newBrief() {
  await flushSave();
  const b = await api.saveBrief({ title: 'Новый брифинг', type: 'interview', language: 'auto', docs: [] });
  await refreshLists();
  openBrief(b.id, { focusTitle: true });
}

async function openBrief(id, { focusTitle = false } = {}) {
  await flushSave();
  const b = await api.getBrief(id);
  if (!b) return showWelcome();
  state.brief = { docs: [], language: 'auto', type: 'other', ...b };
  state.view = { type: 'brief', id };
  renderBrief();
  renderSidebar();
  if (focusTitle) {
    const t = $('#brief-title');
    t.focus();
    t.select();
  }
}

function updateTokenBadge() {
  const el = $('#token-badge');
  if (el && state.brief) el.textContent = `Контекст: ${tokensLabel(briefTokens(state.brief))}`;
}

function renderBrief() {
  const b = state.brief;
  const typeOpts = Object.entries(state.meta.types)
    .map(([k, v]) => `<option value="${k}" ${b.type === k ? 'selected' : ''}>${esc(v)}</option>`)
    .join('');
  const langOpts = Object.entries(LANGS)
    .map(([k, v]) => `<option value="${k}" ${b.language === k ? 'selected' : ''}>${esc(v)}</option>`)
    .join('');

  $('#view').innerHTML = `
  <div class="brief">
    <header class="brief-head">
      <div class="brief-head-main">
        <input id="brief-title" class="title-input" value="${esc(b.title)}" placeholder="Название разговора" />
        <div class="brief-meta">
          <select id="brief-type">${typeOpts}</select>
          <select id="brief-lang">${langOpts}</select>
          <span id="token-badge" class="badge"></span>
          <span id="save-status" class="faint">Сохранено</span>
        </div>
      </div>
      <div class="brief-actions">
        <button id="delete-brief" class="ghost danger" title="Удалить брифинг">Удалить</button>
        <button id="start-live" class="primary big">▶ Начать разговор</button>
      </div>
    </header>

    <div class="brief-grid">
      <div class="fields">
        ${FIELDS.map(
          (f) => `
          <label class="field">
            <span class="field-label">${esc(f.label)}</span>
            <textarea data-field="${f.key}" rows="${f.rows}" placeholder="${esc(f.hint)}">${esc(b[f.key] || '')}</textarea>
          </label>`
        ).join('')}
      </div>

      <div class="side">
        <section class="card">
          <div class="card-head">
            <h3>Материалы</h3>
            <button id="add-files">+ Файлы</button>
          </div>
          <p class="faint small">Резюме, вакансия, презентация в PDF, скриншоты, фото заметок, таблицы CSV. PDF и картинки Claude видит целиком — со сканами, графиками и таблицами.</p>
          <div id="docs" class="docs"></div>
          <div id="drop-zone" class="drop-zone">Перетащите сюда PDF, картинки, DOCX или любые текстовые файлы</div>
        </section>

        <section class="card">
          <div class="card-head">
            <h3>Подготовка с ИИ</h3>
            <div class="row-gap" id="prep-actions"></div>
          </div>
          <div id="prep" class="prep"></div>
        </section>
      </div>
    </div>
  </div>`;

  $('#brief-title').addEventListener('input', (e) => {
    b.title = e.target.value;
    scheduleSave();
  });
  $('#brief-type').addEventListener('change', (e) => {
    b.type = e.target.value;
    scheduleSave();
  });
  $('#brief-lang').addEventListener('change', (e) => {
    b.language = e.target.value;
    scheduleSave();
  });
  for (const ta of document.querySelectorAll('[data-field]')) {
    ta.addEventListener('input', () => {
      b[ta.dataset.field] = ta.value;
      scheduleSave();
    });
  }
  $('#add-files').addEventListener('click', addFiles);
  $('#delete-brief').addEventListener('click', deleteBrief);
  $('#start-live').addEventListener('click', startLive);
  setupDropZone();
  renderDocs();
  renderPrep();
  updateTokenBadge();
}

function renderDocs() {
  const b = state.brief;
  const el = $('#docs');
  if (!el) return;
  el.innerHTML = (b.docs || [])
    .map(
      (d) => `<div class="doc-wrap">
        <div class="doc">
          <div class="doc-icon ${d.kind === 'library' ? 'library' : d.kind || 'text'}">${esc(docBadge(d))}</div>
          <div class="doc-body">
            <div class="doc-name" title="${esc(d.name)}">${esc(d.name)}</div>
            <div class="faint small">${esc(docMeta(d))}</div>
          </div>
          <button class="ghost icon" data-remove-doc="${d.id}" title="Убрать">✕</button>
        </div>
        ${d.kind === 'library' ? libraryRow(d) : ''}
      </div>`
    )
    .join('');
  for (const btn of el.querySelectorAll('[data-remove-doc]')) {
    btn.addEventListener('click', () => {
      const id = btn.dataset.removeDoc;
      if (state.digests[id]) api.cancelDigest(id);
      b.docs = b.docs.filter((d) => d.id !== id);
      renderDocs();
      scheduleSave();
    });
  }
  for (const btn of el.querySelectorAll('[data-digest]')) {
    btn.addEventListener('click', () => startDigest(btn.dataset.digest));
  }
  for (const btn of el.querySelectorAll('[data-digest-stop]')) {
    btn.addEventListener('click', () => api.cancelDigest(btn.dataset.digestStop));
  }
  for (const btn of el.querySelectorAll('[data-digest-show]')) {
    btn.addEventListener('click', async () => {
      const id = btn.dataset.digestShow;
      if (state.digestOpen[id] !== undefined) delete state.digestOpen[id];
      else state.digestOpen[id] = await api.digestText(id);
      renderDocs();
    });
  }
}

// Status line under a large document: search is always on; the digest is built on request.
function libraryRow(d) {
  const job = state.digests[d.id];
  const parts = d.source === 'scan' ? Math.ceil((d.pages || 1) / 80) : Math.ceil((d.chars || 1) / 150_000);
  let status;
  let actions;
  if (job) {
    status = job.stage === 'reduce' ? 'Свожу части в один конспект…' : `Конспект: прочитано частей ${job.done} из ${job.total}…`;
    actions = `<button class="tiny" data-digest-stop="${d.id}">Стоп</button>`;
  } else if (d.digestChars) {
    status = `Конспект готов (${tokensLabel(Math.round(d.digestChars / 3.2))})${d.source === 'scan' ? '' : ' · поиск по фрагментам включён'}`;
    actions = `<button class="tiny ghost" data-digest-show="${d.id}">${state.digestOpen[d.id] !== undefined ? 'Скрыть' : 'Показать'}</button><button class="tiny ghost" data-digest="${d.id}" title="≈ ${parts + 1} запросов к Claude">Обновить</button>`;
  } else {
    status =
      d.source === 'scan'
        ? 'Скан без текста: поиск недоступен, нужен конспект.'
        : 'Поиск по фрагментам включён. Конспект даст общую картину.';
    actions = `<button class="tiny ${d.source === 'scan' ? 'primary' : ''}" data-digest="${d.id}" title="≈ ${parts + 1} запросов к Claude">Сделать конспект</button>`;
  }
  const open = state.digestOpen[d.id];
  return `<div class="lib-row">
      <div class="lib-status small">${esc(status)}</div>
      <div class="lib-actions">${actions}</div>
    </div>
    ${open !== undefined ? `<div class="lib-digest md small">${open ? window.md.render(open) : '<p class="faint">Конспект пуст.</p>'}</div>` : ''}`;
}

async function startDigest(docId) {
  const problem = modelProblem();
  if (problem) {
    toast(problem, 'warn');
    return openSettings();
  }
  await flushSave();
  try {
    state.digests[docId] = { stage: 'map', done: 0, total: 0 };
    renderDocs();
    await api.buildDigest(state.brief.id, docId);
  } catch (err) {
    delete state.digests[docId];
    renderDocs();
    toast(err.message, 'err');
  }
}

api.on('library:progress', ({ docId, stage, done, total }) => {
  state.digests[docId] = { stage, done, total };
  if (state.view.type === 'brief') renderDocs();
});

api.on('library:done', ({ briefId, docId, digestChars }) => {
  delete state.digests[docId];
  const d = state.brief?.id === briefId ? state.brief.docs.find((x) => x.id === docId) : null;
  if (d) {
    d.digestChars = digestChars;
    d.digestAt = Date.now();
    if (state.digestOpen[docId] !== undefined) delete state.digestOpen[docId];
    renderDocs();
    updateTokenBadge();
    scheduleSave();
  }
  toast('Конспект готов — он будет в контексте каждой подсказки.');
});

api.on('library:error', ({ docId, error }) => {
  delete state.digests[docId];
  if (state.view.type === 'brief') renderDocs();
  if (error) toast(error, 'err');
});

function addDocs(list) {
  const b = state.brief;
  const errors = [];
  for (const d of list) {
    if (d.error) {
      errors.push(d.error);
      continue;
    }
    const images = b.docs.filter((x) => x.kind === 'image').length;
    const pages = b.docs.reduce((n, x) => n + (x.kind === 'pdf' ? x.pages || 0 : 0), 0); // large docs aren't sent whole
    if (d.kind === 'image' && images >= MAX_IMAGES) {
      errors.push(`«${d.name}»: к брифингу можно приложить до ${MAX_IMAGES} картинок.`);
      continue;
    }
    if (d.kind === 'pdf' && pages + d.pages > MAX_PDF_PAGES) {
      errors.push(`«${d.name}»: всего в PDF выйдет больше ${MAX_PDF_PAGES} страниц — столько Claude за раз не читает.`);
      continue;
    }
    b.docs.push(d);
    if (d.kind === 'library') {
      toast(`«${d.name}» слишком большой, чтобы целиком идти в каждый запрос. В разговоре к подсказкам будут добавляться подходящие фрагменты; для общей картины нажмите «Сделать конспект».`, 'warn');
    }
  }
  if (errors.length) toast(errors.join(' '), 'err');
  renderDocs();
  scheduleSave();
}

async function addFiles() {
  try {
    addDocs(await api.pickFiles());
  } catch (err) {
    toast(err.message, 'err');
  }
}

function setupDropZone() {
  const zone = $('#drop-zone');
  const root = $('.brief');
  root.addEventListener('dragover', (e) => {
    e.preventDefault();
    zone.classList.add('over');
  });
  root.addEventListener('dragleave', (e) => {
    if (!root.contains(e.relatedTarget)) zone.classList.remove('over');
  });
  root.addEventListener('drop', async (e) => {
    e.preventDefault();
    zone.classList.remove('over');
    const paths = [...e.dataTransfer.files].map((f) => api.pathForFile(f)).filter(Boolean);
    if (!paths.length) return;
    zone.textContent = 'Добавляю…';
    try {
      addDocs(await api.addPaths(paths));
    } catch (err) {
      toast(err.message, 'err');
    } finally {
      zone.textContent = 'Перетащите сюда PDF, картинки, DOCX или любые текстовые файлы';
    }
  });
}

function renderPrep() {
  const b = state.brief;
  const el = $('#prep');
  const actions = $('#prep-actions');
  if (!el) return;
  const job = state.prep && state.prep.briefId === b.id ? state.prep : null;

  if (job) {
    actions.innerHTML = '<button id="prep-stop">Остановить</button>';
    el.innerHTML = job.text
      ? `<div class="md">${window.md.render(job.text)}</div>`
      : '<div class="thinking"><span></span><span></span><span></span> Разбираю брифинг…</div>';
    $('#prep-stop').addEventListener('click', () => api.cancelPrep(job.jobId));
    return;
  }

  if (b.prep && state.prepEditing) {
    actions.innerHTML = '<button id="prep-done-edit" class="primary">Готово</button>';
    el.innerHTML = `<textarea id="prep-text" rows="18">${esc(b.prep)}</textarea>`;
    $('#prep-text').addEventListener('input', (e) => {
      b.prep = e.target.value;
      scheduleSave();
    });
    $('#prep-done-edit').addEventListener('click', () => {
      state.prepEditing = false;
      renderPrep();
    });
    return;
  }

  if (b.prep) {
    actions.innerHTML = `<button id="prep-edit" class="ghost">Править</button><button id="prep-run">Заново</button>`;
    el.innerHTML = `<div class="md">${window.md.render(b.prep)}</div>
      <p class="faint small prep-note">Этот разбор тоже попадёт в контекст подсказок.</p>`;
    $('#prep-edit').addEventListener('click', () => {
      state.prepEditing = true;
      renderPrep();
    });
  } else {
    actions.innerHTML = '<button id="prep-run" class="primary">Подготовить</button>';
    el.innerHTML = `<p class="muted small">ИИ прочитает брифинг и составит: вероятные вопросы с ответами, возражения, ваши вопросы, первую фразу и чего не хватает в контексте.</p>`;
  }
  $('#prep-run').addEventListener('click', runPrep);
}

async function runPrep() {
  await flushSave();
  const b = state.brief;
  const problem = modelProblem();
  if (problem) {
    toast(problem, 'warn');
    return openSettings();
  }
  try {
    const jobId = await api.startPrep(b);
    state.prep = { jobId, text: '', briefId: b.id };
    renderPrep();
  } catch (err) {
    toast(err.message, 'err');
  }
}

api.on('prep:delta', ({ jobId, delta }) => {
  if (state.prep?.jobId !== jobId) return;
  state.prep.text += delta;
  if (state.view.type === 'brief' && state.brief?.id === state.prep.briefId) {
    const el = $('#prep .md');
    if (el) el.innerHTML = window.md.render(state.prep.text);
    else renderPrep();
  }
});

api.on('prep:done', async ({ jobId, text }) => {
  if (state.prep?.jobId !== jobId) return;
  const briefId = state.prep.briefId;
  state.prep = null;
  if (state.brief?.id === briefId) {
    state.brief.prep = text;
    await api.saveBrief(state.brief);
    renderPrep();
    updateTokenBadge();
  } else {
    const b = await api.getBrief(briefId);
    if (b) await api.saveBrief({ ...b, prep: text });
  }
});

api.on('prep:error', ({ jobId, error }) => {
  if (state.prep?.jobId !== jobId) return;
  state.prep = null;
  if (!/abort/i.test(error)) toast(error, 'err');
  renderPrep();
});

async function deleteBrief() {
  const b = state.brief;
  if (!confirm(`Удалить брифинг «${b.title || 'Без названия'}»? История разговоров останется.`)) return;
  clearTimeout(state.saveTimer);
  state.saveTimer = null;
  await api.deleteBrief(b.id);
  state.brief = null;
  await refreshLists();
  showWelcome();
}

async function startLive() {
  await flushSave();
  if (usesClaudeCode()) await refreshClaudeCode();
  const problem = modelProblem();
  if (problem) {
    toast(problem, 'warn');
    return openSettings();
  }
  if (!state.keys.deepgram && !confirm('Ключ Deepgram не задан, поэтому разговор не будет расшифровываться. Подсказки по вашему вопросу и по снимку экрана работать будут. Начать?')) {
    return;
  }
  try {
    await api.startLive(state.brief.id);
  } catch (err) {
    toast(err.message, 'err');
  }
}

// ------------------------------------------------------------ sessions

async function openSession(id) {
  await flushSave();
  const s = await api.getSession(id);
  if (!s) return showWelcome();
  state.view = { type: 'session', id, tab: state.view.type === 'session' && state.view.id === id ? state.view.tab : 'summary' };
  state.session = s;
  renderSession();
  renderSidebar();
}

function renderSession() {
  const s = state.session;
  const tab = state.view.tab || 'summary';
  const live = state.summaries[s.id];
  const summary = live?.running ? live.text : s.summary || live?.text || '';

  let body = '';
  if (tab === 'summary') {
    if (!s.lines.length) body = '<p class="muted">Расшифровки нет, поэтому итоги не составлены.</p>';
    else if (live?.running && !summary) body = '<div class="thinking"><span></span><span></span><span></span> Составляю итоги…</div>';
    else if (summary) body = `<div class="md summary">${window.md.render(summary)}</div>`;
    else if (live?.error) body = `<p class="error-text">${esc(live.error)}</p>`;
    else body = '<p class="muted">Итоги ещё не составлены.</p>';
  } else if (tab === 'transcript') {
    body = s.lines.length
      ? `<div class="transcript">${s.lines
          .map(
            (l) => `<div class="tline ${l.speaker}">
              <span class="tline-time">${fmtClock(l.at - s.startedAt)}</span>
              <span class="tline-who">${l.speaker === 'me' ? 'Я' : 'Собеседник'}</span>
              <span class="tline-text">${esc(l.text)}</span></div>`
          )
          .join('')}</div>`
      : '<p class="muted">Расшифровки нет.</p>';
  } else {
    body = (s.hints || []).length
      ? s.hints
          .map(
            (h) => `<div class="card hint-card">
              <div class="faint small">${fmtClock(h.at - s.startedAt)} · ${esc(kindLabel(h.kind))}${h.auto ? ' · авто' : ''}${h.question ? ' · «' + esc(h.question) + '»' : ''}</div>
              <div class="md">${window.md.render(h.text)}</div></div>`
          )
          .join('')
      : '<p class="muted">Подсказок не было.</p>';
  }

  $('#view').innerHTML = `
  <div class="session">
    <header class="brief-head">
      <div class="brief-head-main">
        <h1 class="session-title">${esc(s.title)}</h1>
        <div class="faint">${fmtDate(s.startedAt)} · ${fmtDuration((s.endedAt || s.startedAt) - s.startedAt)} · ${plural(s.lines.length, ['реплика', 'реплики', 'реплик'])} · ${plural((s.hints || []).length, ['подсказка', 'подсказки', 'подсказок'])}</div>
      </div>
      <div class="brief-actions">
        <button id="del-session" class="ghost danger">Удалить</button>
        ${s.lines.length ? `<button id="redo-summary" ${live?.running ? 'disabled' : ''}>${summary ? 'Пересоставить итоги' : 'Составить итоги'}</button>` : ''}
        ${summary ? '<button id="copy-summary">Копировать итоги</button>' : ''}
      </div>
    </header>
    <div class="tabs">
      <button class="tab ${tab === 'summary' ? 'active' : ''}" data-tab="summary">Итоги</button>
      <button class="tab ${tab === 'transcript' ? 'active' : ''}" data-tab="transcript">Расшифровка</button>
      <button class="tab ${tab === 'hints' ? 'active' : ''}" data-tab="hints">Подсказки · ${(s.hints || []).length}</button>
    </div>
    <div class="session-body">${body}</div>
  </div>`;

  for (const t of document.querySelectorAll('[data-tab]')) {
    t.addEventListener('click', () => {
      state.view.tab = t.dataset.tab;
      renderSession();
    });
  }
  $('#del-session').addEventListener('click', async () => {
    if (!confirm('Удалить запись разговора вместе с расшифровкой?')) return;
    await api.deleteSession(s.id);
    await refreshLists();
    showWelcome();
  });
  $('#redo-summary')?.addEventListener('click', async () => {
    state.summaries[s.id] = { text: '', running: true };
    renderSession();
    await api.summarize(s.id);
  });
  $('#copy-summary')?.addEventListener('click', async () => {
    await navigator.clipboard.writeText(summary);
    toast('Итоги скопированы');
  });
}

function kindLabel(kind) {
  return { hint: 'Что сказать', ask: 'Вопрос', screen: 'Экран', followup: 'Что спросить', recap: 'Что я пропустил' }[kind] || kind;
}

api.on('session:ended', async ({ id }) => {
  await refreshLists();
  const s = await api.getSession(id);
  if (s?.lines.length) state.summaries[id] = { text: '', running: true };
  openSession(id);
});

api.on('summary:delta', ({ id, delta }) => {
  const st = (state.summaries[id] ||= { text: '', running: true });
  st.text += delta;
  if (state.view.type === 'session' && state.view.id === id && (state.view.tab || 'summary') === 'summary') {
    const el = $('.session-body .md');
    if (el) el.innerHTML = window.md.render(st.text);
    else renderSession();
  }
});

api.on('summary:done', async ({ id, text }) => {
  state.summaries[id] = { text, running: false };
  if (state.view.type === 'session' && state.view.id === id) {
    state.session = await api.getSession(id);
    renderSession();
  }
  refreshLists();
});

api.on('summary:error', ({ id, error }) => {
  state.summaries[id] = { text: '', running: false, error };
  if (state.view.type === 'session' && state.view.id === id) renderSession();
});

// ------------------------------------------------------------ settings

async function openSettings() {
  await flushSave();
  state.view = { type: 'settings' };
  ({ settings: state.settings, keys: state.keys } = await api.getSettings());
  renderSettings();
  renderSidebar();
  if (usesClaudeCode()) {
    await refreshClaudeCode();
    if (state.view.type === 'settings') renderSettings();
  }
}

async function audioInputs() {
  try {
    return (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audioinput');
  } catch {
    return [];
  }
}

async function renderSettings() {
  const s = state.settings;
  const k = state.keys;
  const inputs = await audioInputs();
  if (state.view.type !== 'settings') return; // user navigated away while devices were loading
  const labelsHidden = inputs.length && inputs.every((d) => !d.label);
  const devOpts = (selected, extra) =>
    extra +
    inputs
      .filter((d) => d.deviceId && d.deviceId !== 'default' && d.deviceId !== 'communications')
      .map((d, i) => `<option value="${esc(d.deviceId)}" ${selected === d.deviceId ? 'selected' : ''}>${esc(d.label || `Микрофон ${i + 1}`)}</option>`)
      .join('');

  const keyRow = (name, title, ok, fromEnv, link, placeholder) => `
    <div class="setting">
      <div class="setting-text">
        <div class="setting-title">${title} <span class="pill ${ok ? 'ok' : 'bad'}">${ok ? (fromEnv ? 'из переменной окружения' : 'задан') : 'не задан'}</span></div>
        <div class="faint small">${link}</div>
      </div>
      <div class="key-input">
        <input type="password" id="key-${name}" placeholder="${placeholder}" autocomplete="off" spellcheck="false" />
        <button data-save-key="${name}">Сохранить</button>
        ${ok && !fromEnv ? `<button class="ghost" data-clear-key="${name}">Удалить</button>` : ''}
      </div>
    </div>`;

  const cc = state.cc;
  const ccLine = !usesClaudeCode()
    ? ''
    : !cc
      ? '<div class="cc-status faint small">Проверяю Claude Code…</div>'
      : !cc.installed
        ? '<div class="cc-status bad small">Claude Code не найден. Установите его: <a href="https://claude.com/claude-code" target="_blank">claude.com/claude-code</a> — или укажите путь ниже.</div>'
        : !cc.loggedIn
          ? '<div class="cc-status bad small">Нет входа. Откройте терминал, выполните <code>claude</code> и войдите через <code>/login</code>, затем нажмите «Проверить».</div>'
          : cc.authMethod && cc.authMethod !== 'claude.ai'
            ? `<div class="cc-status bad small">Claude Code вошёл не через подписку (${esc(cc.authMethod)}) — расход пойдёт не с плана Claude.</div>`
            : `<div class="cc-status ok small">Готово: вход через claude.ai${cc.subscription ? ` · план ${esc(cc.subscription[0].toUpperCase() + cc.subscription.slice(1))}` : ''}</div>`;

  $('#view').innerHTML = `
  <div class="settings">
    <h1>Настройки</h1>

    <section class="card">
      <h3>Откуда брать Claude</h3>
      <label class="setting check">
        <div class="setting-text">
          <div class="setting-title">Подписка Claude Code</div>
          <div class="faint small">Запросы идут через ваш установленный <code>claude</code> и расходуют лимиты плана Pro / Max. Ключ не нужен, вход — в самом Claude Code.</div>
          ${ccLine}
        </div>
        <input type="radio" name="backend" value="claude-code" ${usesClaudeCode() ? 'checked' : ''} />
      </label>
      <label class="setting check">
        <div class="setting-text">
          <div class="setting-title">API-ключ Anthropic</div>
          <div class="faint small">Оплата за токены. Первая подсказка быстрее: брифинг заранее прогревается в кэше.</div>
        </div>
        <input type="radio" name="backend" value="api" ${usesClaudeCode() ? '' : 'checked'} />
      </label>
      ${usesClaudeCode() ? `
      <div class="setting">
        <div class="setting-text"><div class="setting-title">Путь к claude</div><div class="faint small">${cc?.path ? `Сейчас: <code>${esc(cc.path)}</code>` : 'Оставьте пустым — найду сам.'}</div></div>
        <div class="key-input">
          <input id="claude-path" placeholder="найти автоматически" value="${esc(s.claudePath || '')}" spellcheck="false" />
          <button id="save-claude-path">Сохранить</button>
          <button id="check-cc">Проверить</button>
        </div>
      </div>` : ''}
    </section>

    <section class="card">
      <h3>Ключи</h3>
      <p class="faint small">Ключи хранятся на этом компьютере, зашифрованные системной связкой ключей.</p>
      ${keyRow('anthropic', 'Anthropic (Claude)', k.anthropic, k.anthropicFromEnv, `Нужен только в режиме «API-ключ». Ключ: <a href="https://platform.claude.com/settings/keys" target="_blank">platform.claude.com</a>`, 'sk-ant-…')}
      ${keyRow('deepgram', 'Deepgram (распознавание речи)', k.deepgram, k.deepgramFromEnv, 'Расшифровка речи в реальном времени. Ключ: <a href="https://console.deepgram.com" target="_blank">console.deepgram.com</a>', 'Ключ Deepgram')}
    </section>

    <section class="card">
      <h3>Подсказки</h3>
      <div class="setting">
        <div class="setting-text"><div class="setting-title">Модель</div><div class="faint small">Opus — точнее, Haiku — быстрее всего отвечает.</div></div>
        <select data-setting="model">${state.meta.models.map((m) => `<option value="${m.id}" ${s.model === m.id ? 'selected' : ''}>${esc(m.label)}</option>`).join('')}</select>
      </div>
      <div class="setting">
        <div class="setting-text"><div class="setting-title">Длина подсказки</div></div>
        <select data-setting="hintLength">
          <option value="short" ${s.hintLength === 'short' ? 'selected' : ''}>Коротко — до 70 слов</option>
          <option value="detailed" ${s.hintLength === 'detailed' ? 'selected' : ''}>Подробнее — до 180 слов</option>
        </select>
      </div>
      <label class="setting check">
        <div class="setting-text"><div class="setting-title">Автоподсказки</div><div class="faint small">Подсказывать сразу, когда собеседник задаёт вопрос.</div></div>
        <input type="checkbox" data-setting="autoHints" ${s.autoHints ? 'checked' : ''} />
      </label>
    </section>

    <section class="card">
      <h3>Звук</h3>
      <div class="setting">
        <div class="setting-text"><div class="setting-title">Язык разговора</div><div class="faint small">«Авто» распознаёт русский, английский и ещё 8 языков, даже вперемешку.</div></div>
        <select data-setting="sttLanguage">
          <option value="multi" ${s.sttLanguage === 'multi' ? 'selected' : ''}>Авто (несколько языков)</option>
          <option value="ru" ${s.sttLanguage === 'ru' ? 'selected' : ''}>Русский</option>
          <option value="en" ${s.sttLanguage === 'en' ? 'selected' : ''}>Английский</option>
        </select>
      </div>
      <div class="setting">
        <div class="setting-text"><div class="setting-title">Мой микрофон</div></div>
        <select data-setting="micDeviceId">${devOpts(s.micDeviceId, `<option value="default" ${s.micDeviceId === 'default' ? 'selected' : ''}>Системный по умолчанию</option>`)}</select>
      </div>
      <div class="setting">
        <div class="setting-text"><div class="setting-title">Голос собеседника</div><div class="faint small">Системный звук — всё, что играет в динамиках или наушниках (Zoom, Meet, Telegram). Либо выберите виртуальное устройство вроде BlackHole.</div></div>
        <select data-setting="themSource">${devOpts(s.themSource, `<option value="system" ${s.themSource === 'system' ? 'selected' : ''}>Системный звук</option>`)}</select>
      </div>
      ${labelsHidden ? '<div class="setting"><div class="faint small">Названия устройств скрыты, пока нет доступа к микрофону.</div><button id="unlock-devices">Показать устройства</button></div>' : ''}
    </section>

    <section class="card">
      <h3>Окно подсказок</h3>
      <label class="setting check">
        <div class="setting-text"><div class="setting-title">Не показывать при демонстрации экрана</div><div class="faint small">Ваши заметки не попадут в трансляцию, если вы шарите экран.</div></div>
        <input type="checkbox" data-setting="hideFromScreenShare" ${s.hideFromScreenShare ? 'checked' : ''} />
      </label>
      <div class="setting">
        <div class="setting-text"><div class="setting-title">Горячие клавиши во время разговора</div></div>
        <div class="shortcuts">
          <div><kbd>⌘</kbd> <kbd>↩</kbd> что сказать</div>
          <div><kbd>⌘</kbd> <kbd>⇧</kbd> <kbd>↩</kbd> разобрать экран</div>
          <div><kbd>⌘</kbd> <kbd>\\</kbd> скрыть / показать</div>
        </div>
      </div>
    </section>
  </div>`;

  for (const el of document.querySelectorAll('[data-setting]')) {
    el.addEventListener('change', async () => {
      const value = el.type === 'checkbox' ? el.checked : el.value;
      state.settings = await api.saveSettings({ [el.dataset.setting]: value });
      toast('Сохранено');
    });
  }
  for (const radio of document.querySelectorAll('input[name="backend"]')) {
    radio.addEventListener('change', async () => {
      state.settings = await api.saveSettings({ backend: radio.value });
      state.cc = null;
      renderSettings();
      renderSidebar();
      await refreshClaudeCode();
      if (state.view.type === 'settings') renderSettings();
    });
  }
  $('#save-claude-path')?.addEventListener('click', async () => {
    state.settings = await api.saveSettings({ claudePath: $('#claude-path').value.trim() });
    state.cc = null;
    renderSettings();
    await refreshClaudeCode();
    if (state.view.type === 'settings') renderSettings();
  });
  $('#check-cc')?.addEventListener('click', async () => {
    state.cc = null;
    renderSettings();
    await refreshClaudeCode();
    if (state.view.type === 'settings') renderSettings();
  });
  for (const btn of document.querySelectorAll('[data-save-key]')) {
    btn.addEventListener('click', async () => {
      const name = btn.dataset.saveKey;
      const value = $(`#key-${name}`).value.trim();
      if (!value) return toast('Вставьте ключ', 'warn');
      state.keys = await api.setKey(name, value);
      toast('Ключ сохранён');
      renderSettings();
      renderSidebar();
    });
  }
  for (const btn of document.querySelectorAll('[data-clear-key]')) {
    btn.addEventListener('click', async () => {
      state.keys = await api.setKey(btn.dataset.clearKey, '');
      renderSettings();
      renderSidebar();
    });
  }
  $('#unlock-devices')?.addEventListener('click', async () => {
    try {
      const st = await navigator.mediaDevices.getUserMedia({ audio: true });
      st.getTracks().forEach((t) => t.stop());
    } catch {
      toast('Доступ к микрофону не выдан', 'err');
    }
    renderSettings();
  });
}

// ------------------------------------------------------------ boot

function showWelcome() {
  state.view = { type: 'welcome' };
  state.brief = null;
  $('#view').innerHTML = '';
  $('#view').appendChild($('#tpl-welcome').content.cloneNode(true));
  renderSidebar();
}

(async function boot() {
  state.meta = await api.meta();
  document.body.classList.add(`platform-${state.meta.platform}`);
  ({ settings: state.settings, keys: state.keys } = await api.getSettings());
  refreshClaudeCode();
  await refreshLists();
  if (state.briefs.length) openBrief(state.briefs[0].id);
  else showWelcome();
})();
