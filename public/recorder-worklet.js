// AudioWorklet, der den Mikrofon-Eingang in Blöcken an den Main-Thread schickt: ein Kanal (mono)
// oder zwei (Stereo-Spur, wenn der Eingang zwei Kanäle liefert). Zusätzlich wird der Zeitstempel
// des ersten Blocks mitgeschickt, damit die Aufnahme sample-genau auf die Timeline gelegt werden kann.
const BLOCK = 4096;

class RecorderProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.recording = false;
    this.channels = 1;
    this.buffers = [new Float32Array(BLOCK)];
    this.fill = 0;
    // Nach 'dispose' meldet process() Ende, sonst rechnet ein abgelegter Recorder ewig weiter
    this.alive = true;
    this.port.onmessage = (e) => {
      // Ältere Aufrufer schicken nur 'start' / 'stop'
      const cmd = typeof e.data === 'string' ? e.data : e.data.cmd;
      if (cmd === 'start') {
        this.channels = e.data.channels === 2 ? 2 : 1;
        this.buffers = Array.from({ length: this.channels }, () => new Float32Array(BLOCK));
        this.recording = true;
        this.fill = 0;
        this.sentStart = false;
      } else if (cmd === 'stop') {
        this.flush();
        this.recording = false;
        this.port.postMessage({ type: 'done' });
      } else if (cmd === 'dispose') {
        this.recording = false;
        this.alive = false;
      }
    };
  }

  flush() {
    if (this.fill > 0) {
      this.port.postMessage({ type: 'chunk', data: this.buffers.map((b) => b.slice(0, this.fill)) });
      this.fill = 0;
    }
  }

  process(inputs) {
    const input = inputs[0];
    if (this.recording && input && input[0]) {
      if (!this.sentStart) {
        this.port.postMessage({ type: 'start', time: currentTime });
        this.sentStart = true;
      }
      const n = input[0].length;
      for (let i = 0; i < n; i++) {
        for (let c = 0; c < this.channels; c++) {
          // Liefert der Eingang weniger Kanäle, wird der erste verdoppelt
          this.buffers[c][this.fill] = (input[c] ?? input[0])[i];
        }
        if (++this.fill === BLOCK) this.flush();
      }
    }
    return this.alive;
  }
}

registerProcessor('recorder-processor', RecorderProcessor);
