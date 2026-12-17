/* Live overlay: shows hints, the live transcript and audio levels. */
// `api` is the global exposed by preload.js (contextBridge); redeclaring it would throw.
const $ = (sel) => document.querySelector(sel);
const esc = (s) => window.md.esc(String(s ?? ''));

const KIND_LABEL = { hint: 'Что сказать', ask: 'Ваш вопрос', screen: 'Экран', followup: 'Что спросить', recap: 'Что я пропустил' };
const STT_LABEL = { connecting: 'подключаюсь…', live: 'слушаю', reconnecting: 'переподключаюсь…', stopped: 'выкл.', error: 'ошибка' };

const state = {
  info: null,
  paused: false,
  current: null, // { id, kind, question, auto, text, startedAt, el }
  history: [],
  taps: {},
  interim: { me: '', them: '' },
};

// ------------------------------------------------------------ header

function tickTimer() {
  if (!state.info) return;
  const s = Math.floor((Date.now() - state.info.startedAt) / 1000);
  const h = Math.floor(s / 3600);
  const mm = String(Math.floor((s % 3600) / 60)).padStart(2, '0');
  const ss = String(s % 60).padStart(2, '0');
  $('#timer').textContent = h ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

function notice(text, level = 'warn') {
  const el = $('#notice');
  el.className = `notice ${level}`;
  el.textContent = text;
  el.classList.toggle('hidden', !text);
}

$('#end').addEventListener('click', () => {
  Object.values(state.taps).forEach((t) => t.stop());
  api.endLive();
});

$('#pause').addEventListener('click', async () => {
  state.paused = !state.paused;
  await api.pause(state.paused);
  Object.values(state.taps).forEach((t) => t.setMuted(state.paused));
  $('#pause').textContent = state.paused ? '▶' : '⏸';
  $('#pause').title = state.paused ? 'Продолжить' : 'Пауза: не слушать';
  document.body.classList.toggle('paused', state.paused);
});

$('#auto').addEventListener('change', (e) => api.setAutoHints(e.target.checked));

$('#toggle-transcript').addEventListener('click', () => {
  const pane = $('#transcript-pane');
  pane.classList.toggle('hidden');
  $('#toggle-transcript').classList.toggle('on', !pane.classList.contains('hidden'));
  scrollTranscript(true);
});

$('#toggle-settings').addEventListener('click', () => $('#settings-row').classList.toggle('hidden'));
$('#opacity').addEventListener('input', (e) => api.setOpacity(e.target.value));

// ------------------------------------------------------------ hints

function requestHint(kind, question = '') {
  api.hint({ kind, question });
}

for (const btn of document.querySelectorAll('[data-kind]')) {
  btn.addEventListener('click', () => requestHint(btn.dataset.kind));
}

$('#ask-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const q = $('#ask').value.trim();
  if (!q) return requestHint('hint');
  requestHint('ask', q);
  $('#ask').value = '';
});

$('#hint-stop').addEventListener('click', () => api.cancelHint());
$('#hint-copy').addEventListener('click', async () => {
  const text = state.current?.text || '';
  if (text) await navigator.clipboard.writeText(text.replace(/\*\*/g, ''));
  $('#hint-copy').textContent = 'Скопировано';
  setTimeout(() => ($('#hint-copy').textContent = 'Копировать'), 1200);
});

function archiveCurrent() {
  const c = state.current;
  if (c && c.text && c.done) {
    state.history.unshift(c);
    state.history = state.history.slice(0, 20);
    renderHistory();
  }
}

function renderHistory() {
  $('#history').innerHTML = state.history
    .map(
      (h) => `<details class="past">
        <summary><span class="hint-kind small">${esc(KIND_LABEL[h.kind] || h.kind)}</span>
          <span class="past-preview">${esc(h.question || h.text.replace(/[*_`#]/g, '').trim().split('\n')[0].replace(/^\s*(?:[-•]|\d+[.)])\s*/, ''))}</span></summary>
        <div class="md">${window.md.render(h.text)}</div>
      </details>`
    )
    .join('');
}

function renderCurrent() {
  const c = state.current;
  $('#empty').classList.toggle('hidden', Boolean(c) || state.history.length > 0);
  $('#hint').classList.toggle('hidden', !c);
  if (!c) return;
  $('#hint-kind').textContent = KIND_LABEL[c.kind] || c.kind;
  $('#hint-meta').textContent = [c.auto ? 'авто' : '', c.question ? `«${c.question}»` : '', c.error ? '' : c.done ? '' : '…']
    .filter(Boolean)
    .join(' · ');
  $('#hint-stop').classList.toggle('hidden', c.done);
  $('#hint-copy').classList.toggle('hidden', !c.done || !c.text);
  const body = $('#hint-body');
  if (c.error) body.innerHTML = `<p class="error-text">${esc(c.error)}</p>`;
  else if (!c.text) body.innerHTML = `<div class="thinking"><span></span><span></span><span></span>${c.kind === 'screen' ? 'Смотрю на экран…' : 'Думаю…'}</div>`;
  else body.innerHTML = window.md.render(c.text);
  $('#hint').classList.toggle('streaming', !c.done);
}

api.on('hint:start', ({ id, kind, question, auto }) => {
  archiveCurrent();
  state.current = { id, kind, question, auto, text: '', done: false, startedAt: Date.now() };
  renderCurrent();
  $('#hint-area').scrollTop = 0;
});

let raf = 0;
api.on('hint:delta', ({ id, delta }) => {
  if (state.current?.id !== id) return;
  state.current.text += delta;
  if (!raf) raf = requestAnimationFrame(() => ((raf = 0), renderCurrent()));
});

api.on('hint:done', ({ id, text }) => {
  if (state.current?.id !== id) return;
  Object.assign(state.current, { text, done: true });
  renderCurrent();
});

api.on('hint:cancelled', ({ id }) => {
  if (state.current?.id !== id) return;
  state.current.done = true;
  if (!state.current.text) state.current = null;
  renderCurrent();
});

api.on('hint:error', ({ id, error }) => {
  if (state.current?.id !== id) return;
  Object.assign(state.current, { error, done: true });
  renderCurrent();
});

api.on('live:notice', ({ text, level }) => notice(text, level));

// Claude Code subscription usage, reported by the CLI with every request.
api.on('live:quota', (info) => {
  const w = info?.unifiedWindows || {};
  const pct = (x) => `${Math.round((x?.utilization || 0) * 100)}%`;
  const parts = [];
  if (w.five_hour) parts.push(`${pct(w.five_hour)} за 5 ч`);
  if (w.seven_day) parts.push(`${pct(w.seven_day)} за неделю`);
  if (!parts.length) return;
  const limited = info.status && info.status !== 'allowed';
  const resets = info.resetsAt ? new Date(info.resetsAt * 1000).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' }) : '';
  const el = $('#quota');
  el.textContent = limited ? `Лимит Claude исчерпан${resets ? `, сброс в ${resets}` : ''}` : `Подписка Claude: ${parts.join(' · ')}`;
  el.className = `quota ${limited ? 'limited' : ''}`;
});

// ------------------------------------------------------------ transcript

function fmtClock(ts) {
  const s = Math.max(0, Math.floor((ts - state.info.startedAt) / 1000));
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}

function scrollTranscript(force) {
  const pane = $('#transcript-pane');
  const nearBottom = pane.scrollHeight - pane.scrollTop - pane.clientHeight < 80;
  if (force || nearBottom) pane.scrollTop = pane.scrollHeight;
}

function addLine(line) {
  const el = document.createElement('div');
  el.className = `tl ${line.speaker}`;
  el.innerHTML = `<span class="tl-time">${fmtClock(line.at)}</span><span class="tl-who">${line.speaker === 'me' ? 'Я' : 'Собеседник'}</span><span class="tl-text">${esc(line.text)}</span>`;
  $('#transcript').appendChild(el);
}

function renderInterim() {
  for (const speaker of ['them', 'me']) {
    let el = document.getElementById(`interim-${speaker}`);
    const text = state.interim[speaker];
    if (!text) {
      el?.remove();
      continue;
    }
    if (!el) {
      el = document.createElement('div');
      el.id = `interim-${speaker}`;
      el.className = `tl interim ${speaker}`;
    }
    $('#transcript').appendChild(el); // keep interim lines at the bottom
    el.innerHTML = `<span class="tl-time"></span><span class="tl-who">${speaker === 'me' ? 'Я' : 'Собеседник'}</span><span class="tl-text">${esc(text)}</span>`;
  }
}

api.on('live:line', (line) => {
  addLine(line);
  renderInterim();
  scrollTranscript();
});

api.on('live:interim', ({ speaker, text }) => {
  state.interim[speaker] = text;
  renderInterim();
  scrollTranscript();
});

api.on('live:stt-status', ({ speaker, status, detail }) => {
  const el = $(`#st-${speaker}`);
  el.textContent = STT_LABEL[status] || status;
  el.className = `st ${status}`;
  if (status === 'error' && detail) notice(detail, 'err');
  if (status === 'live') {
    const n = $('#notice');
    if (n.classList.contains('err') && /Deepgram/.test(n.textContent)) notice('');
  }
});

// ------------------------------------------------------------ audio

function setLevel(speaker, rms) {
  const pct = Math.min(100, Math.round(Math.sqrt(rms) * 160));
  $(`#lvl-${speaker}`).style.width = `${state.paused ? 0 : pct}%`;
}

async function startAudio() {
  const s = state.info.settings;
  const problems = [];
  try {
    const mic = await window.audioCapture.micStream(s.micDeviceId);
    state.taps.me = await window.audioCapture.tap(mic, {
      onChunk: (c) => !state.paused && api.sendAudio('me', c),
      onLevel: (r) => setLevel('me', r),
    });
  } catch (err) {
    problems.push(`Микрофон: ${err.message}`);
    $('#st-me').textContent = 'нет доступа';
    $('#st-me').className = 'st error';
  }
  // System audio normally comes from the native helper in the main process; screen-share capture
  // is only the fallback when the helper is unavailable or has failed.
  if (!state.info.themViaHelper) {
    const err = await startThemFallback();
    if (err) problems.push(`Собеседник: ${err}`);
  }
  if (problems.length) notice(problems.join(' '), 'err');
}

async function startThemFallback() {
  try {
    const them = await window.audioCapture.themStream(state.info.settings.themSource);
    const track = them.getAudioTracks()[0];
    track.addEventListener('ended', () => notice('Захват системного звука остановлен.', 'err'));
    state.taps.them = await window.audioCapture.tap(them, {
      onChunk: (c) => !state.paused && api.sendAudio('them', c),
      onLevel: (r) => setLevel('them', r),
    });
    return null;
  } catch (err) {
    $('#st-them').textContent = 'нет доступа';
    $('#st-them').className = 'st error';
    return err.message;
  }
}

// Level meter for audio captured by the main process (the system-audio helper).
api.on('live:level', ({ speaker, rms }) => setLevel(speaker, rms));

api.on('live:tap-failed', async ({ message }) => {
  if (state.taps.them) return;
  const err = await startThemFallback();
  notice(err ? `Собеседник: ${message}. Запасной способ тоже не сработал: ${err}` : `Собеседник: ${message} — переключился на захват через демонстрацию экрана.`, err ? 'err' : 'warn');
});

// ------------------------------------------------------------ boot

(async function boot() {
  state.info = await api.liveInfo();
  if (!state.info) return;
  $('#title').textContent = state.info.title;
  $('#auto').checked = Boolean(state.info.settings.autoHints);
  for (const l of state.info.lines) addLine(l);
  setInterval(tickTimer, 1000);
  tickTimer();
  if (!state.info.hasDeepgram) {
    notice('Расшифровка выключена: нет ключа Deepgram. Вопросы и снимок экрана работают.', 'warn');
    $('#st-me').textContent = 'выкл.';
    $('#st-them').textContent = 'выкл.';
  } else {
    startAudio();
  }
})();
