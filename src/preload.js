// Narrow bridge between the windows and the main process.
const { contextBridge, ipcRenderer, webUtils } = require('electron');

async function call(channel, ...args) {
  const res = await ipcRenderer.invoke(channel, ...args);
  if (!res.ok) throw new Error(res.error);
  return res.data;
}

function on(channel, fn) {
  const listener = (_e, payload) => fn(payload);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

contextBridge.exposeInMainWorld('api', {
  meta: () => call('app:meta'),

  getSettings: () => call('settings:get'),
  saveSettings: (patch) => call('settings:save', patch),
  setKey: (name, value) => call('keys:set', name, value),
  claudeCodeStatus: () => call('cc:status'),

  listBriefs: () => call('briefs:list'),
  getBrief: (id) => call('briefs:get', id),
  saveBrief: (brief) => call('briefs:save', brief),
  deleteBrief: (id) => call('briefs:delete', id),
  pickFiles: () => call('briefs:pick-files'),
  addPaths: (paths) => call('briefs:add-paths', paths),
  pathForFile: (file) => webUtils.getPathForFile(file), // drag-and-drop File → local path

  buildDigest: (briefId, docId) => call('library:digest', briefId, docId),
  cancelDigest: (docId) => call('library:cancel', docId),
  digestText: (docId) => call('library:digest-text', docId),

  startPrep: (brief) => call('prep:start', brief),
  cancelPrep: (jobId) => call('prep:cancel', jobId),

  listSessions: () => call('sessions:list'),
  getSession: (id) => call('sessions:get', id),
  deleteSession: (id) => call('sessions:delete', id),
  summarize: (id) => call('sessions:summarize', id),

  startLive: (briefId) => call('live:start', briefId),
  liveInfo: () => call('live:info'),
  hint: (opts) => call('live:hint', opts),
  cancelHint: () => call('live:cancel-hint'),
  pause: (paused) => call('live:pause', paused),
  endLive: () => call('live:end'),
  setOpacity: (v) => call('live:opacity', v),
  setAutoHints: (on) => call('live:toggle-autohints', on),
  sendAudio: (speaker, chunk) => ipcRenderer.send('live:audio', speaker, chunk),

  on,
});
