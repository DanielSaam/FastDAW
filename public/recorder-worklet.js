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

  // Volle Blöcke werden übergeben statt kopiert (transfer): kein zweiter Puffer, weniger
  // Speicherbereinigung im Main-Thread bei langen Aufnahmen. Danach bekommt der Recorder neue Puffer.
  flush() {
    if (this.fill === 0) return;
    const data = this.fill === BLOCK ? this.buffers : this.buffers.map((b) => b.slice(0, this.fill));
    this.port.postMessage({ type: 'chunk', data }, data.map((d) => d.buffer));
    this.buffers = Array.from({ length: this.channels }, () => new Float32Array(BLOCK));
    this.fill = 0;
  }

  process(inputs) {
    const input = inputs[0];
    if (this.recording && input && input[0]) {
      if (!this.sentStart) {
        this.port.postMessage({ type: 'start', time: currentTime });
        this.sentStart = true;
      }
      const n = input[0].length;
      let done = 0;
      while (done < n) {
        const take = Math.min(n - done, BLOCK - this.fill);
        for (let c = 0; c < this.channels; c++) {
          // Liefert der Eingang weniger Kanäle, wird der erste verdoppelt
          this.buffers[c].set((input[c] ?? input[0]).subarray(done, done + take), this.fill);
        }
        this.fill += take;
        done += take;
        if (this.fill === BLOCK) this.flush();
      }
    }
    return this.alive;
  }
}

registerProcessor('recorder-processor', RecorderProcessor);
