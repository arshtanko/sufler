// System audio ("Собеседник") via the native Core Audio tap helper (native/AudioTap.swift).
// Chromium's screen-share capture (getDisplayMedia + loopback) fails to start on macOS 26 with
// Electron 45 even with permissions granted, so on macOS the other side is captured here instead.
// The helper writes 16 kHz mono int16 PCM to stdout; it needs the "System Audio Recording" permission.
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const CHUNK_BYTES = 3200; // 100 ms at 16 kHz, 16-bit mono

function helperPath() {
  const candidates = [
    path.join(process.resourcesPath || '', 'bin', 'sufler-audiotap'), // packaged app
    path.join(__dirname, '..', '..', 'native', 'sufler-audiotap'), // npm start
  ];
  return candidates.find((p) => {
    try {
      fs.accessSync(p, fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
}

const available = () => process.platform === 'darwin' && Boolean(helperPath());

/**
 * @param {object} cb
 * @param {(chunk: Buffer) => void} cb.onChunk  100 ms of PCM
 * @param {(rms: number) => void} cb.onLevel
 * @param {() => void} cb.onReady
 * @param {(message: string) => void} cb.onError   helper failed or exited unexpectedly
 * @returns {{ stop(): void }}
 */
function start({ onChunk, onLevel, onReady, onError }) {
  const child = spawn(helperPath(), [], { stdio: ['ignore', 'pipe', 'pipe'] });
  let pending = Buffer.alloc(0);
  let stderr = '';
  let ready = false;
  let stopped = false;

  child.stdout.on('data', (data) => {
    pending = pending.length ? Buffer.concat([pending, data]) : data;
    while (pending.length >= CHUNK_BYTES) {
      const chunk = Buffer.from(pending.subarray(0, CHUNK_BYTES));
      pending = pending.subarray(CHUNK_BYTES);
      let sq = 0;
      for (let i = 0; i < chunk.length; i += 2) {
        const v = chunk.readInt16LE(i) / 32768;
        sq += v * v;
      }
      onLevel?.(Math.sqrt(sq / (CHUNK_BYTES / 2)));
      onChunk(chunk);
    }
  });
  child.stderr.on('data', (d) => {
    stderr = (stderr + d.toString()).slice(-2000);
    if (!ready && /^ready /m.test(stderr)) {
      ready = true;
      onReady?.();
    }
  });
  child.on('error', (err) => !stopped && onError?.(err.message));
  child.on('exit', (code, signal) => {
    if (stopped) return;
    const why = stderr.match(/^error .+$/m)?.[0] || `код ${code ?? signal}`;
    onError?.(`помощник системного звука остановился (${why})`);
  });

  return {
    stop() {
      stopped = true;
      child.kill('SIGTERM');
    },
  };
}

module.exports = { available, start };
