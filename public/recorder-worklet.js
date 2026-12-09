// AudioWorklet, der den Mikrofon-Eingang (Kanal 0, mono) in Blöcken an den Main-Thread schickt.
// Zusätzlich wird der Zeitstempel des ersten Blocks mitgeschickt, damit die Aufnahme
// sample-genau auf die Timeline gelegt werden kann.
class RecorderProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.recording = false;
    this.buffer = new Float32Array(4096);
    this.fill = 0;
    this.port.onmessage = (e) => {
      if (e.data === 'start') {
        this.recording = true;
        this.fill = 0;
        this.sentStart = false;
      } else if (e.data === 'stop') {
        this.flush();
        this.recording = false;
        this.port.postMessage({ type: 'done' });
      }
    };
  }

  flush() {
    if (this.fill > 0) {
      this.port.postMessage({ type: 'chunk', data: this.buffer.slice(0, this.fill) });
      this.fill = 0;
    }
  }

  process(inputs) {
    const input = inputs[0];
    if (this.recording && input && input[0]) {
      const ch = input[0];
      if (!this.sentStart) {
        this.port.postMessage({ type: 'start', time: currentTime });
        this.sentStart = true;
      }
      for (let i = 0; i < ch.length; i++) {
        this.buffer[this.fill++] = ch[i];
        if (this.fill === this.buffer.length) this.flush();
      }
    }
    return true;
  }
}

registerProcessor('recorder-processor', RecorderProcessor);
