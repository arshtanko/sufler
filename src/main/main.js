const path = require('path');
const {
  app,
  BrowserWindow,
  ipcMain,
  dialog,
  globalShortcut,
  desktopCapturer,
  screen,
  session: electronSession,
  systemPreferences,
  shell,
} = require('electron');

const store = require('./store');
const llm = require('./llm');
const prompts = require('./prompts');
const { importFile } = require('./files');
const library = require('./library');
const { DeepgramChannel } = require('./stt');
const systemAudio = require('./systemaudio');

const RENDERER = path.join(__dirname, '..', 'renderer');
const PRELOAD = path.join(__dirname, '..', 'preload.js');
const KEEPALIVE_MS = 270_000; // re-warm the 5-minute prompt cache while the call is quiet
const LIVE_TRANSCRIPT_CHARS = 60_000;

let mainWin = null;
let overlayWin = null;
let live = null; // the conversation in progress

// ---------------------------------------------------------------- windows

function createMainWindow() {
  mainWin = new BrowserWindow({
    width: 1180,
    height: 800,
    minWidth: 900,
    minHeight: 600,
    title: 'Суфлёр',
    backgroundColor: '#0f1115',
    titleBarStyle: 'hiddenInset',
    show: false,
    webPreferences: { preload: PRELOAD, contextIsolation: true, nodeIntegration: false },
  });
  // When started from a terminal inside another app, macOS would leave the window behind it.
  mainWin.once('ready-to-show', () => {
    mainWin.show();
    app.focus({ steal: true });
  });
  mainWin.loadFile(path.join(RENDERER, 'index.html'));
  mainWin.on('closed', () => (mainWin = null));
  mainWin.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
}

function createOverlay() {
  const settings = store.getSettings();
  const { workArea } = screen.getPrimaryDisplay();
  const width = 460;
  overlayWin = new BrowserWindow({
    width,
    height: Math.min(720, workArea.height - 40),
    x: workArea.x + workArea.width - width - 16,
    y: workArea.y + 16,
    minWidth: 360,
    minHeight: 260,
    frame: false,
    transparent: true,
    resizable: true,
    alwaysOnTop: true,
    skipTaskbar: true,
    fullscreenable: false,
    hasShadow: true,
    webPreferences: { preload: PRELOAD, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false },
  });
  overlayWin.setAlwaysOnTop(true, 'floating');
  overlayWin.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  overlayWin.setContentProtection(Boolean(settings.hideFromScreenShare));
  overlayWin.loadFile(path.join(RENDERER, 'overlay.html'));
  overlayWin.on('closed', () => {
    overlayWin = null;
    if (live) endLive(); // closed with ⌘W or similar
  });
}

const toMain = (ch, payload) => mainWin && !mainWin.isDestroyed() && mainWin.webContents.send(ch, payload);
const toOverlay = (ch, payload) => overlayWin && !overlayWin.isDestroyed() && overlayWin.webContents.send(ch, payload);

// ---------------------------------------------------------------- live conversation

function startLive(briefId) {
  if (live) throw new Error('Разговор уже идёт.');
  const brief = store.getBrief(briefId);
  if (!brief) throw new Error('Брифинг не найден.');
  const settings = store.getSettings();

  live = {
    id: store.newId(),
    brief,
    settings,
    model: settings.model,
    backend: settings.backend,
    system: prompts.systemPrompt(library.hydrate(store.attachmentsDir(), brief), settings),
    index: new library.Index(store.attachmentsDir(), brief.docs),
    startedAt: Date.now(),
    paused: false,
    lines: [], // committed utterances {speaker, text, at}
    pending: { me: { finals: [], interim: '', at: 0 }, them: { finals: [], interim: '', at: 0 } },
    hints: [], // {id, kind, question, text, at}
    current: null, // in-flight hint {id, kind, abort}
    lastAutoAt: 0,
    keepAliveTimer: null,
    stt: {},
    attachments: [],
    attachmentsReady: null,
  };

  // Upload PDFs/images (or reuse earlier uploads) while the overlay opens; hints wait for this.
  const session = live;
  session.attachmentsReady = llm
    .attachmentBlocks(brief.docs, settings.backend)
    .then((blocks) => {
      session.attachments = blocks;
    })
    .catch((err) => toOverlay('live:notice', { level: 'warn', text: `Вложения не загрузились: ${llm.friendlyError(err)}` }));

  const dgKey = store.deepgramKey();
  if (dgKey) {
    for (const speaker of ['me', 'them']) {
      live.stt[speaker] = new DeepgramChannel({
        apiKey: dgKey,
        language: settings.sttLanguage,
        onEvent: (evt) => onTranscriptEvent(speaker, evt),
        onStatus: (status, detail) => toOverlay('live:stt-status', { speaker, status, detail }),
      });
      live.stt[speaker].start();
    }
    startSystemAudio();
  }

  registerShortcuts();
  scheduleKeepAlive(true);
  createOverlay();
  if (mainWin) mainWin.minimize();
}

// The other side: system audio through the native Core Audio helper (see systemaudio.js).
// If it can't run, the overlay falls back to Chromium screen-share capture.
function startSystemAudio() {
  if (live.settings.themSource !== 'system' || !systemAudio.available()) return;
  const session = live;
  let lastLevel = 0;
  session.themViaHelper = true;
  session.tap = systemAudio.start({
    onChunk: (chunk) => {
      if (live === session && !session.paused) session.stt.them?.send(chunk);
    },
    onLevel: (rms) => {
      const now = Date.now();
      if (now - lastLevel < 90) return;
      lastLevel = now;
      toOverlay('live:level', { speaker: 'them', rms: session.paused ? 0 : rms });
    },
    onError: (message) => {
      if (live !== session) return;
      session.themViaHelper = false;
      session.tapError = message;
      toOverlay('live:tap-failed', { message });
    },
  });
}

function scheduleKeepAlive(now = false) {
  if (!live || live.backend !== 'api') return;
  clearTimeout(live.keepAliveTimer);
  const fire = async () => {
    if (!live) return;
    await live.attachmentsReady;
    if (!live) return;
    const usage = await llm.warmCache({ model: live.model, system: live.system, attachments: live.attachments });
    if (usage?.error) toOverlay('live:notice', { level: 'warn', text: usage.error });
    scheduleKeepAlive();
  };
  live.keepAliveTimer = setTimeout(fire, now ? 0 : KEEPALIVE_MS);
}

function onTranscriptEvent(speaker, evt) {
  if (!live || live.paused) return;
  const p = live.pending[speaker];
  if (evt.kind === 'interim') {
    if (!p.finals.length && !p.interim) p.at = Date.now();
    p.interim = evt.text;
  } else if (evt.kind === 'final') {
    if (!p.finals.length && !p.interim) p.at = Date.now();
    p.finals.push(evt.text);
    p.interim = '';
  } else if (evt.kind === 'utterance_end') {
    const text = [...p.finals, p.interim].join(' ').trim();
    p.finals = [];
    p.interim = '';
    if (text) {
      const line = { speaker, text, at: p.at || Date.now() };
      live.lines.push(line);
      toOverlay('live:line', line);
      maybeAutoHint(line);
    }
  }
  toOverlay('live:interim', { speaker, text: [...p.finals, p.interim].join(' ').trim() });
}

function maybeAutoHint(line) {
  if (!live.settings.autoHints || line.speaker !== 'them') return;
  const words = line.text.split(/\s+/).length;
  const isQuestion = /\?\s*$|\?\s+\S/.test(line.text);
  if (!isQuestion || words < 3) return;
  // Don't interrupt something the user asked for explicitly.
  if (live.current && live.current.kind !== 'hint') return;
  if (Date.now() - live.lastAutoAt < 2500) return;
  live.lastAutoAt = Date.now();
  runHint({ kind: 'hint', auto: true });
}

function transcriptForModel(maxChars) {
  const lines = [...live.lines];
  for (const speaker of ['them', 'me']) {
    const p = live.pending[speaker];
    const text = [...p.finals, p.interim].join(' ').trim();
    if (text) lines.push({ speaker, text: text + ' …', at: p.at || Date.now() });
  }
  lines.sort((a, b) => a.at - b.at);
  return prompts.renderTranscript(lines, live.startedAt, maxChars);
}

// Words to look up in large documents: the user's question and the last things said.
function searchQuery(question) {
  const recent = live.lines.slice(-8);
  const said = (speaker, n) => recent.filter((l) => l.speaker === speaker).slice(-n).map((l) => l.text);
  const pending = ['them', 'me'].map((sp) => [...live.pending[sp].finals, live.pending[sp].interim].join(' '));
  return [question, ...said('them', 2), pending[0], ...said('me', 1), pending[1]].filter(Boolean).join(' ');
}

async function captureScreen() {
  const cursor = screen.getCursorScreenPoint();
  const display = screen.getDisplayNearestPoint(cursor);
  const scale = Math.min(1, 1568 / Math.max(display.size.width, display.size.height));
  const thumbnailSize = {
    width: Math.round(display.size.width * scale),
    height: Math.round(display.size.height * scale),
  };
  const hideOverlay = overlayWin && !live.settings.hideFromScreenShare;
  if (hideOverlay) {
    overlayWin.setOpacity(0);
    await new Promise((r) => setTimeout(r, 120));
  }
  try {
    const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize });
    const source = sources.find((s) => String(s.display_id) === String(display.id)) || sources[0];
    if (!source || source.thumbnail.isEmpty()) {
      throw new Error('Нет доступа к экрану. Разрешите «Запись экрана» в Системных настройках → Конфиденциальность.');
    }
    return source.thumbnail.toJPEG(82).toString('base64');
  } finally {
    if (hideOverlay && overlayWin) overlayWin.setOpacity(1);
  }
}

async function runHint({ kind = 'hint', question = '', auto = false }) {
  if (!live) return;
  if (live.current) live.current.abort();

  const id = store.newId();
  const entry = { id, kind, question, auto, at: Date.now(), text: '' };
  const current = { id, kind, abort: () => {} };
  live.current = current;
  toOverlay('hint:start', { id, kind, question, auto });

  try {
    let imageBase64 = null;
    if (kind === 'screen') imageBase64 = await captureScreen();
    await live?.attachmentsReady;
    if (live?.current !== current) return; // superseded while capturing / uploading

    const content = [...live.attachments, ...prompts.liveUserContent({
      kind,
      question,
      imageBase64,
      transcript: transcriptForModel(LIVE_TRANSCRIPT_CHARS),
      excerpts: live.index.size ? live.index.search(searchQuery(question)) : [],
    })];
    const { done, abort } = llm.streamReply({
      backend: live.backend,
      model: live.model,
      effort: llm.LIVE_EFFORT,
      system: live.system,
      messages: [{ role: 'user', content }],
      maxTokens: 4000,
      onRateLimit: (info) => toOverlay('live:quota', info),
      onText: (delta) => {
        entry.text += delta;
        toOverlay('hint:delta', { id, delta });
      },
    });
    current.abort = abort;
    scheduleKeepAlive();
    const result = await done;
    entry.text = result.text;
    live.hints.push(entry);
    toOverlay('hint:done', { id, text: result.text, cached: result.usage?.cache_read_input_tokens || 0 });
  } catch (err) {
    if (llm.isAbort(err)) {
      toOverlay('hint:cancelled', { id });
    } else {
      toOverlay('hint:error', { id, error: llm.friendlyError(err) });
    }
  } finally {
    if (live && live.current === current) live.current = null;
  }
}

function endLive() {
  if (!live) return;
  const ended = live;
  live = null;
  clearTimeout(ended.keepAliveTimer);
  if (ended.current) ended.current.abort();
  Object.values(ended.stt).forEach((ch) => ch.stop());
  ended.tap?.stop();
  unregisterShortcuts();

  // Flush half-finished utterances into the transcript.
  for (const speaker of ['me', 'them']) {
    const p = ended.pending[speaker];
    const text = [...p.finals, p.interim].join(' ').trim();
    if (text) ended.lines.push({ speaker, text, at: p.at || Date.now() });
  }
  ended.lines.sort((a, b) => a.at - b.at);

  const record = store.saveSession({
    id: ended.id,
    briefId: ended.brief.id,
    title: ended.brief.title || 'Без названия',
    brief: ended.brief,
    startedAt: ended.startedAt,
    endedAt: Date.now(),
    lines: ended.lines,
    hints: ended.hints,
    summary: '',
  });

  if (overlayWin && !overlayWin.isDestroyed()) overlayWin.close();
  if (mainWin) {
    if (mainWin.isMinimized()) mainWin.restore();
    mainWin.show();
    mainWin.focus();
  } else {
    createMainWindow();
  }
  // Give the window a moment to (re)load before streaming the debrief into it.
  setTimeout(() => {
    toMain('session:ended', { id: record.id });
    if (record.lines.length) generateSummary(record.id);
  }, 400);
}

const summaryJobs = new Map();

async function generateSummary(sessionId) {
  const rec = store.getSession(sessionId);
  if (!rec || summaryJobs.has(sessionId)) return;
  summaryJobs.set(sessionId, () => {});
  const settings = store.getSettings();
  const transcript = prompts.renderTranscript(rec.lines, rec.startedAt, 0);
  const p = prompts.summaryPrompt(library.hydrate(store.attachmentsDir(), rec.brief), transcript, rec.hints || []);
  let text = '';
  try {
    const attachments = await llm.attachmentBlocks(rec.brief?.docs, settings.backend);
    const { done, abort } = llm.streamReply({
      backend: settings.backend,
      model: settings.model,
      effort: llm.OFFLINE_EFFORT,
      system: p.system,
      messages: [{ role: 'user', content: [...attachments, { type: 'text', text: p.user }] }],
      maxTokens: 16000,
      onText: (d) => {
        text += d;
        toMain('summary:delta', { id: sessionId, delta: d });
      },
    });
    summaryJobs.set(sessionId, abort);
    const r = await done;
    store.saveSession({ ...store.getSession(sessionId), summary: r.text });
    toMain('summary:done', { id: sessionId, text: r.text });
  } catch (err) {
    toMain('summary:error', { id: sessionId, error: llm.friendlyError(err), partial: text });
  } finally {
    summaryJobs.delete(sessionId);
  }
}

async function importPaths(paths) {
  const out = [];
  for (const file of paths) {
    try {
      out.push(await importFile(file, store.attachmentsDir()));
    } catch (err) {
      out.push({ name: path.basename(file), error: err.message });
    }
  }
  return out;
}

// ---------------------------------------------------------------- shortcuts

const SHORTCUTS = {
  'CommandOrControl+Enter': () => runHint({ kind: 'hint' }),
  'CommandOrControl+Shift+Enter': () => runHint({ kind: 'screen' }),
  'CommandOrControl+\\': () => {
    if (!overlayWin) return;
    if (overlayWin.isVisible()) overlayWin.hide();
    else overlayWin.showInactive();
  },
};

function registerShortcuts() {
  for (const [accel, fn] of Object.entries(SHORTCUTS)) {
    try {
      globalShortcut.register(accel, fn);
    } catch {
      /* taken by another app */
    }
  }
}

function unregisterShortcuts() {
  for (const accel of Object.keys(SHORTCUTS)) globalShortcut.unregister(accel);
}

// ---------------------------------------------------------------- IPC

function handle(channel, fn) {
  ipcMain.handle(channel, async (_e, ...args) => {
    try {
      return { ok: true, data: await fn(...args) };
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }
  });
}

function registerIpc() {
  handle('app:meta', () => ({
    models: llm.MODELS,
    types: Object.fromEntries(Object.entries(prompts.CONVERSATION_TYPES).map(([k, v]) => [k, v.label])),
    platform: process.platform,
    version: app.getVersion(),
  }));

  handle('settings:get', () => ({ settings: store.getSettings(), keys: store.keyStatus() }));
  handle('cc:status', () => llm.claudeCodeStatus());
  handle('settings:save', (patch) => store.saveSettings(patch));
  handle('keys:set', async (name, value) => {
    if (!['anthropic', 'deepgram'].includes(name)) throw new Error('unknown key');
    await store.setSecret(name, (value || '').trim());
    return store.keyStatus();
  });

  handle('briefs:list', () => store.listBriefs());
  handle('briefs:get', (id) => store.getBrief(id));
  handle('briefs:save', (brief) => store.saveBrief(brief));
  handle('briefs:delete', (id) => store.deleteBrief(id));
  handle('briefs:pick-files', async () => {
    // No type filter: anything Claude can read is accepted, the rest is explained after picking.
    const res = await dialog.showOpenDialog(mainWin, {
      title: 'Добавить материалы к брифингу',
      message: 'PDF, картинки, DOCX и любые текстовые файлы',
      properties: ['openFile', 'multiSelections'],
    });
    return res.canceled ? [] : importPaths(res.filePaths);
  });
  handle('briefs:add-paths', (paths) => importPaths((paths || []).filter((p) => typeof p === 'string' && p)));

  const prepJobs = new Map();
  handle('prep:start', (brief) => {
    const settings = store.getSettings();
    const dir = store.attachmentsDir();
    const p = prompts.prepPrompt(library.hydrate(dir, brief));
    const index = new library.Index(dir, brief.docs);
    const prepExcerpts = index.size
      ? index.search([brief.goal, brief.them, brief.keyPoints, brief.questions, brief.objections].filter(Boolean).join(' '), 30_000)
      : [];
    const jobId = store.newId();
    let cancelled = false;
    prepJobs.set(jobId, () => (cancelled = true));
    (async () => {
      try {
        const attachments = await llm.attachmentBlocks(brief.docs, settings.backend);
        if (cancelled) throw new Error('aborted');
        const { done, abort } = llm.streamReply({
          backend: settings.backend,
          model: settings.model,
          effort: llm.OFFLINE_EFFORT,
          system: p.system,
          messages: [{ role: 'user', content: [...attachments, ...[prompts.excerptsBlock(prepExcerpts)].filter(Boolean), { type: 'text', text: p.user }] }],
          maxTokens: 16000,
          onText: (delta) => toMain('prep:delta', { jobId, delta }),
        });
        prepJobs.set(jobId, abort);
        const r = await done;
        toMain('prep:done', { jobId, text: r.text });
      } catch (err) {
        toMain('prep:error', { jobId, error: llm.friendlyError(err) });
      } finally {
        prepJobs.delete(jobId);
      }
    })();
    return jobId;
  });
  handle('prep:cancel', (jobId) => prepJobs.get(jobId)?.());

  // Digest of a large document, built part by part with Claude (see library.js).
  const digestJobs = new Map(); // docId -> cancel()
  handle('library:digest', (briefId, docId) => {
    if (digestJobs.has(docId)) return true;
    const brief = store.getBrief(briefId);
    const doc = brief?.docs?.find((d) => d.id === docId);
    if (!doc || doc.kind !== 'library') throw new Error('Документ не найден — сохраните брифинг и попробуйте снова.');
    const settings = store.getSettings();
    const aborts = new Set();
    let cancelled = false;
    digestJobs.set(docId, () => {
      cancelled = true;
      aborts.forEach((a) => a());
    });
    const ask = (system, content) => {
      const r = llm.streamReply({
        backend: settings.backend,
        model: settings.model,
        effort: llm.OFFLINE_EFFORT,
        system,
        messages: [{ role: 'user', content }],
        maxTokens: 16000,
        onText: () => {},
      });
      aborts.add(r.abort);
      return r.done.then((x) => x.text).finally(() => aborts.delete(r.abort));
    };
    (async () => {
      try {
        const digest = await library.buildDigest({
          dir: store.attachmentsDir(),
          doc,
          brief,
          ask,
          concurrency: settings.backend === 'claude-code' ? 2 : 3,
          isCancelled: () => cancelled,
          onProgress: (p) => toMain('library:progress', { briefId, docId, ...p }),
        });
        const fresh = store.getBrief(briefId);
        const d = fresh?.docs?.find((x) => x.id === docId);
        if (d) {
          Object.assign(d, { digestChars: digest.length, digestAt: Date.now() });
          store.saveBrief(fresh);
        }
        toMain('library:done', { briefId, docId, digestChars: digest.length });
      } catch (err) {
        toMain('library:error', { briefId, docId, error: cancelled || llm.isAbort(err) ? null : llm.friendlyError(err) });
      } finally {
        digestJobs.delete(docId);
      }
    })();
    return true;
  });
  handle('library:cancel', (docId) => digestJobs.get(docId)?.());
  handle('library:digest-text', (docId) => {
    if (!/^[\w-]+$/.test(String(docId))) throw new Error('bad id');
    return library.readDigest(store.attachmentsDir(), { id: docId });
  });

  handle('sessions:list', () => store.listSessions());
  handle('sessions:get', (id) => store.getSession(id));
  handle('sessions:delete', (id) => store.deleteSession(id));
  handle('sessions:summarize', (id) => generateSummary(id));

  handle('live:start', async (briefId) => {
    if (process.platform === 'darwin') await systemPreferences.askForMediaAccess('microphone');
    startLive(briefId);
  });
  handle('live:info', () => {
    if (!live) return null;
    return {
      title: live.brief.title || 'Без названия',
      startedAt: live.startedAt,
      settings: live.settings,
      hasDeepgram: Boolean(store.deepgramKey()),
      themViaHelper: Boolean(live.themViaHelper),
      tapError: live.tapError || null,
      lines: live.lines,
      model: live.model,
      backend: live.backend,
    };
  });
  handle('live:hint', (opts) => {
    runHint(opts || {});
  });
  handle('live:cancel-hint', () => live?.current?.abort());
  handle('live:pause', (paused) => {
    if (live) live.paused = Boolean(paused);
    return live?.paused;
  });
  handle('live:end', () => endLive());
  handle('live:opacity', (v) => overlayWin?.setOpacity(Math.max(0.3, Math.min(1, Number(v) || 1))));
  handle('live:toggle-autohints', (on) => {
    if (live) live.settings.autoHints = Boolean(on);
    store.saveSettings({ autoHints: Boolean(on) });
  });

  // Audio chunks: fire-and-forget, ~10 per second per channel.
  ipcMain.on('live:audio', (_e, speaker, chunk) => {
    if (!live || live.paused) return;
    live.stt[speaker]?.send(chunk);
  });
}

// ---------------------------------------------------------------- app lifecycle

app.whenReady().then(async () => {
  await store.loadSecrets();
  // System audio for the "them" channel: getDisplayMedia() in the overlay is answered
  // with the screen + loopback audio (CoreAudio tap on macOS 14.2+). The overlay drops the video track.
  electronSession.defaultSession.setDisplayMediaRequestHandler((_request, callback) => {
    desktopCapturer
      .getSources({ types: ['screen'] })
      .then((sources) => callback(sources[0] ? { video: sources[0], audio: 'loopback' } : {}))
      .catch(() => callback({}));
  });
  electronSession.defaultSession.setPermissionRequestHandler((_wc, permission, cb) => {
    cb(['media', 'display-capture', 'clipboard-sanitized-write'].includes(permission));
  });

  registerIpc();
  try {
    store.gcAttachments();
  } catch {
    /* best effort */
  }
  createMainWindow();

  app.on('activate', () => {
    if (!mainWin) createMainWindow();
  });
});

app.on('will-quit', () => {
  globalShortcut.unregisterAll();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

// Test hook: `SUFLER_SNAPSHOT=/path/prefix npm start` renders both windows to PNG and quits.
if (process.env.SUFLER_SNAPSHOT) require('./snapshot')(process.env.SUFLER_SNAPSHOT, { getMain: () => mainWin, startLive, getOverlay: () => overlayWin, endLive });
