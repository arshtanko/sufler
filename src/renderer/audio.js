// Audio capture for the live overlay: microphone ("me") and system audio or a chosen
// input device ("them"), each resampled to 16 kHz mono PCM16 and streamed to the main process.
(function () {
  // Runs on the audio thread. Box-filter downsampling is plenty for speech recognition.
  const WORKLET = `
  class PcmTap extends AudioWorkletProcessor {
    constructor() {
      super();
      this.ratio = sampleRate / 16000;
      this.acc = 0; this.sum = 0; this.n = 0;
      this.out = new Int16Array(1600); // 100 ms
      this.len = 0; this.sq = 0;
      this.port.onmessage = (e) => { this.muted = e.data.muted; };
    }
    process(inputs) {
      const input = inputs[0];
      if (!input || !input.length) return true;
      const chs = input.length, frames = input[0].length;
      for (let i = 0; i < frames; i++) {
        let v = 0;
        for (let c = 0; c < chs; c++) v += input[c][i];
        this.sum += v / chs; this.n++; this.acc += 1;
        if (this.acc >= this.ratio) {
          this.acc -= this.ratio;
          let s = this.muted ? 0 : this.sum / this.n;
          this.sum = 0; this.n = 0;
          s = s > 1 ? 1 : s < -1 ? -1 : s;
          this.sq += s * s;
          this.out[this.len++] = s < 0 ? s * 0x8000 : s * 0x7fff;
          if (this.len === this.out.length) {
            const rms = Math.sqrt(this.sq / this.len);
            this.port.postMessage({ pcm: this.out.buffer, rms }, [this.out.buffer]);
            this.out = new Int16Array(1600); this.len = 0; this.sq = 0;
          }
        }
      }
      return true;
    }
  }
  registerProcessor('pcm-tap', PcmTap);`;

  let ctx = null;
  let moduleReady = null;

  async function ensureContext() {
    if (!ctx) {
      ctx = new AudioContext({ latencyHint: 'interactive' });
      const url = URL.createObjectURL(new Blob([WORKLET], { type: 'application/javascript' }));
      moduleReady = ctx.audioWorklet.addModule(url);
    }
    await moduleReady;
    if (ctx.state !== 'running') await ctx.resume();
    return ctx;
  }

  async function tap(stream, { onChunk, onLevel }) {
    const c = await ensureContext();
    const src = c.createMediaStreamSource(stream);
    const node = new AudioWorkletNode(c, 'pcm-tap', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1] });
    const sink = c.createGain();
    sink.gain.value = 0; // keep the graph pulled without playing anything back
    src.connect(node);
    node.connect(sink);
    sink.connect(c.destination);
    node.port.onmessage = (e) => {
      onLevel?.(e.data.rms);
      onChunk(new Uint8Array(e.data.pcm));
    };
    return {
      setMuted: (m) => node.port.postMessage({ muted: m }),
      stop: () => {
        src.disconnect();
        node.disconnect();
        sink.disconnect();
        stream.getTracks().forEach((t) => t.stop());
      },
    };
  }

  async function micStream(deviceId) {
    return navigator.mediaDevices.getUserMedia({
      audio: {
        deviceId: deviceId && deviceId !== 'default' ? { exact: deviceId } : undefined,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
        channelCount: 1,
      },
    });
  }

  async function themStream(source) {
    if (source && source !== 'system') {
      return navigator.mediaDevices.getUserMedia({
        audio: { deviceId: { exact: source }, echoCancellation: false, noiseSuppression: false, autoGainControl: false },
      });
    }
    // The main process answers with the screen + loopback audio; we only keep the audio.
    const stream = await navigator.mediaDevices.getDisplayMedia({ audio: true, video: { width: 320, height: 180, frameRate: 1 } });
    stream.getVideoTracks().forEach((t) => {
      t.stop();
      stream.removeTrack(t);
    });
    const track = stream.getAudioTracks()[0];
    if (!track) throw new Error('Системный звук недоступен.');
    if (track.readyState === 'ended') {
      throw new Error('Нет разрешения на запись системного звука. Системные настройки → Конфиденциальность → Запись экрана и системного звука.');
    }
    return stream;
  }

  window.audioCapture = { tap, micStream, themStream };
})();
