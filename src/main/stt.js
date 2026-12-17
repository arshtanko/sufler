// Streaming speech-to-text via Deepgram (one WebSocket per audio channel).
// Audio arrives from the renderer as 16 kHz mono PCM16 chunks.
const WebSocket = require('ws');

const DG_URL = 'wss://api.deepgram.com/v1/listen';

class DeepgramChannel {
  /**
   * @param {object} opts
   * @param {string} opts.apiKey
   * @param {string} opts.language  'multi' | 'ru' | 'en' | ...
   * @param {(evt: {kind: 'interim'|'final'|'utterance_end', text?: string}) => void} opts.onEvent
   * @param {(status: string, detail?: string) => void} opts.onStatus
   */
  constructor({ apiKey, language, onEvent, onStatus }) {
    this.apiKey = apiKey;
    this.language = language || 'multi';
    this.onEvent = onEvent;
    this.onStatus = onStatus;
    this.ws = null;
    this.queue = [];
    this.closed = false;
    this.retries = 0;
    this.keepAlive = null;
    this.lastAudioAt = 0;
  }

  url() {
    const p = new URLSearchParams({
      model: 'nova-3',
      language: this.language,
      encoding: 'linear16',
      sample_rate: '16000',
      channels: '1',
      interim_results: 'true',
      smart_format: 'true',
      punctuate: 'true',
      endpointing: '300',
      utterance_end_ms: '1200',
      vad_events: 'true',
    });
    return `${DG_URL}?${p.toString()}`;
  }

  start() {
    this.closed = false;
    this.connect();
  }

  connect() {
    this.onStatus('connecting');
    const ws = new WebSocket(this.url(), { headers: { Authorization: `Token ${this.apiKey}` } });
    this.ws = ws;

    ws.on('open', () => {
      this.retries = 0;
      this.onStatus('live');
      for (const chunk of this.queue.splice(0)) ws.send(chunk);
      // Deepgram closes idle sockets after ~10 s without data.
      this.keepAlive = setInterval(() => {
        if (ws.readyState === WebSocket.OPEN && Date.now() - this.lastAudioAt > 4000) {
          ws.send(JSON.stringify({ type: 'KeepAlive' }));
        }
      }, 4000);
    });

    ws.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (msg.type === 'Results') {
        const text = msg.channel?.alternatives?.[0]?.transcript || '';
        if (msg.is_final) {
          if (text) this.onEvent({ kind: 'final', text });
          if (msg.speech_final) this.onEvent({ kind: 'utterance_end' });
        } else if (text) {
          this.onEvent({ kind: 'interim', text });
        }
      } else if (msg.type === 'UtteranceEnd') {
        this.onEvent({ kind: 'utterance_end' });
      }
    });

    ws.on('unexpected-response', (_req, res) => {
      const reason = res.headers['dg-error'] || `HTTP ${res.statusCode}`;
      this.onStatus('error', res.statusCode === 401 ? 'Неверный ключ Deepgram' : `Deepgram: ${reason}`);
      this.closed = true; // auth/config errors won't fix themselves
    });

    ws.on('error', (err) => {
      if (!this.closed) this.onStatus('error', `Deepgram: ${err.message}`);
    });

    ws.on('close', () => {
      clearInterval(this.keepAlive);
      this.keepAlive = null;
      if (this.closed) {
        this.onStatus('stopped');
        return;
      }
      // Network hiccup: reconnect with backoff, buffering audio meanwhile.
      const delay = Math.min(8000, 500 * 2 ** this.retries++);
      this.onStatus('reconnecting');
      setTimeout(() => !this.closed && this.connect(), delay);
    });
  }

  send(chunk) {
    this.lastAudioAt = Date.now();
    const buf = Buffer.from(chunk);
    if (this.ws && this.ws.readyState === WebSocket.OPEN) this.ws.send(buf);
    else if (!this.closed) {
      this.queue.push(buf);
      if (this.queue.length > 200) this.queue.shift(); // ~20 s of audio max
    }
  }

  stop() {
    this.closed = true;
    clearInterval(this.keepAlive);
    const ws = this.ws;
    if (!ws) return;
    if (ws.readyState === WebSocket.OPEN) {
      try {
        ws.send(JSON.stringify({ type: 'CloseStream' }));
      } catch {
        /* ignore */
      }
      setTimeout(() => ws.terminate(), 1500);
    } else {
      ws.terminate();
    }
  }
}

module.exports = { DeepgramChannel };
