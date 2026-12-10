// Oberfläche der nativen Engine (nur Desktop-App): Geräte-Einstellungen im Session-Menü und die
// Latenz-Anzeige unten rechts (Treiber, Samplerate, Puffer, Roundtrip).
import { type AudioConfig, type AudioStatus, type HostInfo, native } from './bridge';
import { type NativeEngine, loadOffsetMs, saveOffsetMs } from './engine';

const BUFFERS = [16, 32, 48, 64, 96, 128, 192, 256, 512, 1024, 2048];

function ms(v: number): string {
  return v.toLocaleString('de-DE', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
}

function esc(s: string): string {
  return s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
}

/** Eine Zeile für Anzeige und Screenshot */
export function latencyLine(s: AudioStatus, dropouts = 0): string {
  if (!s.running) return `Kein Audiogerät${s.error ? `: ${s.error}` : ''}`;
  const block = s.block || s.buffer || 0;
  const bufMs = s.sampleRate ? (block / s.sampleRate) * 1000 : 0;
  const rtl = s.inLatencyMs + s.outLatencyMs;
  return (
    `${s.host} · ${(s.sampleRate / 1000).toLocaleString('de-DE')} kHz · Puffer ${block} (${ms(bufMs)} ms)` +
    ` · Aus ${ms(s.outLatencyMs)} ms` +
    (s.input ? ` · Ein ${ms(s.inLatencyMs)} ms · Round-Trip ${ms(rtl)} ms` : ' · Eingang zu') +
    (dropouts ? ` · ⚠ ${dropouts} Aussetzer` : '')
  );
}

/** Kleine Anzeige unten rechts, immer sichtbar */
export function mountLatencyBadge(engine: NativeEngine): HTMLElement {
  const el = document.createElement('div');
  el.className = 'native-badge';
  const show = (s: AudioStatus) => {
    // Aussetzer seit dem letzten Start der Wiedergabe (beim Öffnen der Streams knackt es oft einmal)
    const drops = engine.dropouts.total;
    const block = s.block || s.buffer || 0;
    el.innerHTML = s.running
      ? `<b>${esc(s.host)}</b> ${(s.sampleRate / 1000).toLocaleString('de-DE')}k/${block}<br>` +
        (s.input ? `RTL ${ms(s.inLatencyMs + s.outLatencyMs)} ms` : `OUT ${ms(s.outLatencyMs)} ms`) +
        (drops ? ` · ⚠ ${drops}` : '')
      : '⚠ KEIN AUDIO';
    el.title = `Native Audio-Engine: ${latencyLine(s, drops)}${s.output ? ` · ${s.output}` : ''}`;
    el.classList.toggle('warn', !s.running || drops > 0);
  };
  show(engine.status);
  const prev = engine.onStatus;
  engine.onStatus = (s) => {
    prev?.(s);
    show(s);
  };
  document.body.append(el);
  return el;
}

/** Abschnitt "Audio-Engine (Desktop)" im Session-Menü */
export class NativeAudioSection {
  readonly el: HTMLFieldSetElement;
  private hosts: HostInfo[] = [];
  private cfg: AudioConfig;

  constructor(private engine: NativeEngine) {
    this.cfg = { ...engine.status.config };
    this.el = document.createElement('fieldset');
    this.el.className = 'native-audio';
    this.el.innerHTML = `
      <legend>Audio-Engine (Desktop, nativ)</legend>
      <div class="panel-row">
        <label>Treiber <select name="n-host"></select></label>
        <label>Samplerate <select name="n-rate"></select></label>
        <label>Puffer <select name="n-buffer"></select></label>
      </div>
      <div class="panel-row">
        <label>Ausgang <select name="n-out"></select></label>
        <label>Kanäle <select name="n-outch"></select></label>
      </div>
      <div class="panel-row">
        <label>Eingang <select name="n-in"></select></label>
        <label>Kanal <select name="n-inch"></select></label>
      </div>
      <div class="panel-row">
        <label>Feinabgleich Aufnahme <input name="n-offset" type="number" min="-200" max="200" step="0.1"> ms</label>
        <button class="hw-flat" data-act="n-apply">Übernehmen</button>
        <button class="hw-flat" data-act="n-scan">Geräte suchen</button>
      </div>
      <p class="hint n-status"></p>
      <p class="hint">Aufnahmen werden über die Zeitstempel des Treibers ausgerichtet (Ein- plus Ausgangslatenz). Liegt ein Take trotzdem daneben, hier nachjustieren: positiv = Take weiter nach vorn. EQ, Kanal-Kompressor und im FX-Rack OPTO, FET, DE-ESSER, GATE, TUBE, TAPE und PROGRAM EQ rechnet die native Engine; PITCH TUNE, CHORUS, Hall, Echo, Sends und Master-Sektion sind im Desktop-Prototyp noch nicht zu hören.</p>`;
    const q = <T extends HTMLElement>(n: string) => this.el.querySelector<T>(`[name=${n}]`)!;
    q<HTMLSelectElement>('n-host').onchange = (e) => {
      this.cfg.host = (e.target as HTMLSelectElement).value || null;
      this.cfg.output = this.cfg.input = null;
      this.render();
    };
    q<HTMLSelectElement>('n-out').onchange = (e) => {
      this.cfg.output = (e.target as HTMLSelectElement).value || null;
      this.render();
    };
    q<HTMLSelectElement>('n-in').onchange = (e) => {
      this.cfg.input = (e.target as HTMLSelectElement).value || null;
      this.render();
    };
    q<HTMLSelectElement>('n-rate').onchange = (e) => (this.cfg.sampleRate = Number((e.target as HTMLSelectElement).value) || null);
    q<HTMLSelectElement>('n-buffer').onchange = (e) => (this.cfg.buffer = Number((e.target as HTMLSelectElement).value) || null);
    q<HTMLSelectElement>('n-outch').onchange = (e) => (this.cfg.outChannel = Number((e.target as HTMLSelectElement).value));
    q<HTMLSelectElement>('n-inch').onchange = (e) => (this.cfg.inChannel = Number((e.target as HTMLSelectElement).value));
    q<HTMLInputElement>('n-offset').onchange = (e) => saveOffsetMs(Number((e.target as HTMLInputElement).value) || 0);
    this.el.querySelector<HTMLButtonElement>('[data-act=n-apply]')!.onclick = () => void this.apply();
    this.el.querySelector<HTMLButtonElement>('[data-act=n-scan]')!.onclick = () => void this.scan();
    const prev = engine.onStatus;
    engine.onStatus = (s) => {
      prev?.(s);
      this.showStatus(s);
    };
  }

  /** Beim Öffnen des Session-Menüs */
  async open(): Promise<void> {
    this.cfg = { ...this.engine.status.config };
    this.el.querySelector<HTMLInputElement>('[name=n-offset]')!.value = String(loadOffsetMs());
    this.showStatus(this.engine.status);
    if (!this.hosts.length) await this.scan();
    else this.render();
  }

  private async scan(): Promise<void> {
    this.status('Suche Audiogeräte…');
    try {
      this.hosts = await native.hosts();
    } catch (e) {
      this.status(`Fehler: ${(e as Error).message ?? e}`);
    }
    this.render();
    this.showStatus(this.engine.status);
  }

  private status(text: string): void {
    this.el.querySelector('.n-status')!.textContent = text;
  }

  private showStatus(s: AudioStatus): void {
    this.status(`${latencyLine(s, this.engine.dropouts.total)}${s.output ? ` · ${s.output}` : ''}${s.input ? ` / ${s.input}` : ''}${s.error && s.running ? ` · ${s.error}` : ''}`);
  }

  private render(): void {
    const q = (n: string) => this.el.querySelector<HTMLSelectElement>(`[name=${n}]`)!;
    const opts = (items: { v: string | number; label: string }[], cur: string | number | null) =>
      items.map((i) => `<option value="${esc(String(i.v))}"${String(i.v) === String(cur ?? '') ? ' selected' : ''}>${esc(i.label)}</option>`).join('');
    const hostName = this.cfg.host ?? this.engine.status.host;
    q('n-host').innerHTML = opts([{ v: '', label: `Automatisch (${this.engine.status.host || '–'})` }, ...this.hosts.map((h) => ({ v: h.name, label: h.name }))], this.cfg.host);
    const host = this.hosts.find((h) => h.name === hostName);
    const outs = host?.outputs ?? [];
    const ins = host?.inputs ?? [];
    q('n-out').innerHTML = opts([{ v: '', label: 'Standard' }, ...outs.map((d) => ({ v: d.id, label: d.name }))], this.cfg.output);
    q('n-in').innerHTML = opts([{ v: '', label: hostName === 'ASIO' ? 'wie Ausgang' : 'Standard' }, ...ins.map((d) => ({ v: d.id, label: d.name }))], this.cfg.input);
    const out = outs.find((d) => d.id === this.cfg.output) ?? outs[0];
    const inp = ins.find((d) => d.id === this.cfg.input) ?? (hostName === 'ASIO' ? ins.find((d) => d.name === out?.name) : ins[0]) ?? ins[0];
    const rates = out?.rates.length ? out.rates : [44100, 48000, 96000];
    q('n-rate').innerHTML = opts([{ v: '', label: 'Gerät' }, ...rates.map((r) => ({ v: r, label: `${(r / 1000).toLocaleString('de-DE')} kHz` }))], this.cfg.sampleRate);
    const bufs = BUFFERS.filter((b) => (out?.bufferMin == null || b >= out.bufferMin) && (out?.bufferMax == null || b <= out.bufferMax));
    q('n-buffer').innerHTML = opts([{ v: '', label: 'Treiber' }, ...bufs.map((b) => ({ v: b, label: `${b} Samples` }))], this.cfg.buffer);
    const outCh = Math.max(2, out?.channels ?? 2);
    q('n-outch').innerHTML = opts(
      Array.from({ length: Math.floor(outCh / 2) }, (_, i) => ({ v: i * 2, label: `${i * 2 + 1}/${i * 2 + 2}` })),
      this.cfg.outChannel,
    );
    const inCh = Math.max(1, inp?.channels ?? 2);
    q('n-inch').innerHTML = opts(
      Array.from({ length: inCh }, (_, i) => ({ v: i, label: i + 1 < inCh ? `${i + 1} (stereo ${i + 1}/${i + 2})` : `${i + 1}` })),
      this.cfg.inChannel,
    );
  }

  private async apply(): Promise<void> {
    this.status('Starte Audio neu…');
    try {
      const before = this.engine.ctx.sampleRate;
      const s = await native.configure(this.cfg);
      await this.engine.reconfigure(s);
      this.showStatus(s);
      // Andere Samplerate: die Oberfläche rechnet Aufnahmen in der Rate des Geräts, also neu laden
      if (s.running && s.sampleRate && s.sampleRate !== before) {
        this.status(`${latencyLine(s)} · Samplerate geändert: App lädt neu…`);
        setTimeout(() => location.reload(), 600);
      }
    } catch (e) {
      this.status(`Fehler: ${(e as Error).message ?? e}`);
    }
  }
}
