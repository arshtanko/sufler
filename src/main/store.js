// Local JSON storage in the app's userData folder.
// API keys are encrypted with the OS keychain (safeStorage) when available.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { app, safeStorage } = require('electron');

const DEFAULT_SETTINGS = {
  backend: 'claude-code', // 'claude-code' (your Claude subscription via the claude CLI) | 'api' (Anthropic API key)
  claudePath: '', // empty = find automatically
  model: 'claude-opus-5-5',
  sttLanguage: 'multi', // multi | ru | en
  autoHints: true,
  hintLength: 'short', // short | detailed
  themSource: 'system', // 'system' (loopback) or a deviceId of an input device (e.g. BlackHole)
  micDeviceId: 'default',
  hideFromScreenShare: true,
  overlayOpacity: 0.94,
};

function dir() {
  const d = app.getPath('userData');
  fs.mkdirSync(path.join(d, 'sessions'), { recursive: true });
  return d;
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir(), file), 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJson(file, data) {
  const full = path.join(dir(), file);
  const tmp = full + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, full);
}

const newId = () => crypto.randomUUID();

// ---------- settings & secrets ----------

function getSettings() {
  return { ...DEFAULT_SETTINGS, ...readJson('settings.json', {}) };
}

function saveSettings(patch) {
  const next = { ...getSettings(), ...patch };
  writeJson('settings.json', next);
  return next;
}

// Secrets are decrypted once at startup (loadSecrets) and kept in memory.
let secretsCache = {};

async function encode(value) {
  if (await safeStorage.isAsyncEncryptionAvailable()) {
    return { enc: true, v: (await safeStorage.encryptStringAsync(value)).toString('base64') };
  }
  return { enc: false, v: value };
}

async function loadSecrets() {
  const stored = readJson('secrets.json', {});
  const out = {};
  let rewrite = false;
  for (const [name, entry] of Object.entries(stored)) {
    try {
      if (!entry.enc) out[name] = entry.v;
      else {
        const { result, shouldReEncrypt } = await safeStorage.decryptStringAsync(Buffer.from(entry.v, 'base64'));
        out[name] = result;
        if (shouldReEncrypt) rewrite = true;
      }
    } catch {
      /* unreadable (e.g. keychain reset): treat as not set */
    }
  }
  secretsCache = out;
  if (rewrite) await persistSecrets();
}

async function persistSecrets() {
  const stored = {};
  for (const [name, value] of Object.entries(secretsCache)) stored[name] = await encode(value);
  writeJson('secrets.json', stored);
}

function getSecret(name) {
  return secretsCache[name] || '';
}

async function setSecret(name, value) {
  if (value) secretsCache[name] = value;
  else delete secretsCache[name];
  await persistSecrets();
}

function anthropicKey() {
  return getSecret('anthropic') || process.env.ANTHROPIC_API_KEY || '';
}

function deepgramKey() {
  return getSecret('deepgram') || process.env.DEEPGRAM_API_KEY || '';
}

function keyStatus() {
  return {
    anthropic: Boolean(anthropicKey()),
    anthropicFromEnv: !getSecret('anthropic') && Boolean(process.env.ANTHROPIC_API_KEY),
    deepgram: Boolean(deepgramKey()),
    deepgramFromEnv: !getSecret('deepgram') && Boolean(process.env.DEEPGRAM_API_KEY),
  };
}

// ---------- briefs (prepared context) ----------

function listBriefs() {
  return readJson('briefs.json', []).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
}

function getBrief(id) {
  return listBriefs().find((b) => b.id === id) || null;
}

function saveBrief(brief) {
  const briefs = readJson('briefs.json', []);
  const now = Date.now();
  const item = { ...brief, id: brief.id || newId(), updatedAt: now, createdAt: brief.createdAt || now };
  const idx = briefs.findIndex((b) => b.id === item.id);
  if (idx >= 0) briefs[idx] = item;
  else briefs.push(item);
  writeJson('briefs.json', briefs);
  return item;
}

function deleteBrief(id) {
  writeJson('briefs.json', readJson('briefs.json', []).filter((b) => b.id !== id));
}

// ---------- finished sessions (history) ----------

function saveSession(session) {
  const item = { ...session, id: session.id || newId() };
  writeJson(path.join('sessions', `${item.id}.json`), item);
  return item;
}

function listSessions() {
  const d = path.join(dir(), 'sessions');
  return fs
    .readdirSync(d)
    .filter((f) => f.endsWith('.json'))
    .map((f) => {
      try {
        const s = JSON.parse(fs.readFileSync(path.join(d, f), 'utf8'));
        return { id: s.id, title: s.title, startedAt: s.startedAt, endedAt: s.endedAt, hasSummary: Boolean(s.summary) };
      } catch {
        return null;
      }
    })
    .filter(Boolean)
    .sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));
}

function getSession(id) {
  return readJson(path.join('sessions', `${id}.json`), null);
}

function deleteSession(id) {
  try {
    fs.unlinkSync(path.join(dir(), 'sessions', `${id}.json`));
  } catch {
    /* already gone */
  }
}

// ---------- attachments (PDFs and images copied into the app) ----------

function attachmentsDir() {
  const d = path.join(dir(), 'attachments');
  fs.mkdirSync(d, { recursive: true });
  return d;
}

function attachmentPath(doc) {
  if (!doc?.file) return null;
  const full = path.join(attachmentsDir(), path.basename(doc.file));
  return fs.existsSync(full) ? full : null;
}

// Files API ids, kept apart from briefs so the editor's autosave can't overwrite them.
// { [docId]: { [keyFingerprint]: fileId } }
function getFileId(docId, fp) {
  return readJson('file-ids.json', {})[docId]?.[fp] || null;
}

function setFileId(docId, fp, fileId) {
  const map = readJson('file-ids.json', {});
  map[docId] = { ...(map[docId] || {}), [fp]: fileId };
  if (!fileId) delete map[docId][fp];
  writeJson('file-ids.json', map);
}

// Delete copies no briefing or saved conversation refers to any more.
function gcAttachments() {
  // Every file belonging to a doc starts with its id: <id>.pdf, <id>.jpg, <id>.chunks.json, <id>.digest.md
  const used = new Set();
  const note = (docs) => (docs || []).forEach((d) => d.id && used.add(d.id));
  listBriefs().forEach((b) => note(b.docs));
  for (const s of listSessions()) note(getSession(s.id)?.brief?.docs);
  const d = attachmentsDir();
  for (const f of fs.readdirSync(d)) {
    if (!used.has(f.split('.')[0])) {
      try {
        fs.unlinkSync(path.join(d, f));
      } catch {
        /* ignore */
      }
    }
  }
}

module.exports = {
  newId,
  attachmentsDir,
  attachmentPath,
  getFileId,
  setFileId,
  gcAttachments,
  getSettings,
  saveSettings,
  loadSecrets,
  setSecret,
  anthropicKey,
  deepgramKey,
  keyStatus,
  listBriefs,
  getBrief,
  saveBrief,
  deleteBrief,
  saveSession,
  listSessions,
  getSession,
  deleteSession,
};
