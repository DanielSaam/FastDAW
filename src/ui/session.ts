// Session-Menü: Sessions verwalten, Name, Tempo, Taktart, Import, Bounce, Latenzausgleich, Backup.
import type { App } from '../app';
import { formatBytes, storageStatus } from '../storage/persist';
import { copyName } from '../sessions';
import { WAV_FORMATS, type WavBits } from '../audio/export';
import { BUFFER_SIZES, type BufferSize, loadBufferSize, saveBufferSize } from '../audio/buffer';
import { SessionBrowser, askName } from './sessions';
import { nativeEngine } from '../audio/create';
import { NativeAudioSection } from '../audio/native/panel';
import { MONITOR_MODES, type MonitorMode } from '../monitoring';

const MONITOR_TEXT: Record<MonitorMode, string> = { off: 'Aus', auto: 'Auto (wie Pro Tools)', input: 'Immer den Eingang' };

export class SessionPanel {
  readonly el: HTMLElement;
  private fileInput: HTMLInputElement;
  private backupInput: HTMLInputElement;
  readonly browser: SessionBrowser;

  constructor(private app: App) {
    this.el = document.createElement('div');
    this.el.className = 'panel-backdrop hidden';
    this.el.innerHTML = `
      <div class="panel">
        <div class="panel-title">SESSION <button class="panel-close" aria-label="Schließen">✕</button></div>
        <div class="panel-row sess-row">
          <button class="hw-flat" data-act="sessions">Sessions…</button>
          <button class="hw-flat" data-act="new">Neu…</button>
          <button class="hw-flat" data-act="saveas">Speichern unter…</button>
        </div>
        <label>Name <input name="name" maxlength="40"></label>
        <div class="panel-row">
          <label>Tempo <input name="bpm" type="number" min="30" max="300" step="1"></label>
          <label>Taktart <select name="beats"><option value="3">3/4</option><option value="4">4/4</option><option value="5">5/4</option><option value="6">6/8</option><option value="7">7/8</option></select></label>
        </div>
        <div class="panel-row">
          <label><input type="checkbox" name="countin"> Vorzähler (1 Takt) vor Aufnahme</label>
        </div>
        <div class="panel-row">
          <label>Mithören <select name="monitor">${MONITOR_MODES.map((m) => `<option value="${m}">${MONITOR_TEXT[m]}</option>`).join('')}</select></label>
        </div>
        <p class="hint">Die scharfe Spur hört ihren Eingang durch EQ, Kompressor, FX-Rack und Sends (Alt+I). Auto: im Stillstand und beim Aufnehmen, beim Abspielen die Aufnahme. Mit Kopfhörern hören; Direct Monitoring am Interface dann zudrehen.</p>
        <div class="panel-row">
          <button class="hw-flat" data-act="import">Audio importieren…</button>
          <button class="hw-flat" data-act="bounce">Bounce to Disk (WAV)</button>
          <label>Format <select name="wavbits">${WAV_FORMATS.map((f) => `<option value="${f.bits}">${f.label}</option>`).join('')}</select></label>
        </div>
        <fieldset class="web-audio">
          <legend>Audio-Puffer</legend>
          <div class="panel-row">
            <label>Größe <select name="buffer">${BUFFER_SIZES.map((b) => `<option value="${b.id}">${b.label}</option>`).join('')}</select></label>
            <button class="hw-flat" data-act="reload" hidden>Neu laden</button>
          </div>
          <p class="hint buffer-info"></p>
        </fieldset>
        <fieldset class="web-audio">
          <legend>Latenzausgleich für Aufnahmen</legend>
          <div class="panel-row">
            <label><input type="checkbox" name="auto"> automatisch</label>
            <label><input name="latency" type="number" min="0" max="1000" step="1"> ms</label>
            <button class="hw-flat" data-act="measure">Messen</button>
          </div>
          <p class="hint">Zum Messen Kopfhörer abziehen und Lautstärke aufdrehen: Das Handy spielt Klicks ab und hört sie mit dem Mikrofon wieder. Der gemessene Wert wird übernommen.</p>
          <p class="hint measure-result"></p>
        </fieldset>
        <fieldset>
          <legend>Sicherung</legend>
          <div class="panel-row">
            <button class="hw-flat" data-act="backup">Backup speichern</button>
            <button class="hw-flat" data-act="restore">Backup laden…</button>
            <button class="hw-flat" data-act="persist">Dauerhaft speichern</button>
          </div>
          <p class="hint storage-info"></p>
          <p class="hint">Das Backup (.fastdaw) enthält die Session mit allen Aufnahmen in voller Qualität. Laden legt daraus eine neue Session an, die aktuelle bleibt erhalten.</p>
        </fieldset>
      </div>`;
    this.fileInput = document.createElement('input');
    this.fileInput.type = 'file';
    this.fileInput.accept = 'audio/*,.wav,.mp3,.ogg,.m4a,.flac';
    this.fileInput.multiple = true;
    this.fileInput.hidden = true;
    this.backupInput = document.createElement('input');
    this.backupInput.type = 'file';
    // Kein accept-Filter: Android kennt die Endung .fastdaw nicht und würde die Datei sonst ausgrauen
    this.backupInput.hidden = true;
    this.el.append(this.fileInput, this.backupInput);
    // Desktop-App: Geräte der nativen Engine statt Browser-Puffer und Latenzmessung
    const ne = nativeEngine(app.engine);
    if (ne) {
      this.nativeSection = new NativeAudioSection(ne);
      const web = this.el.querySelectorAll<HTMLElement>('.web-audio');
      web.forEach((f) => (f.hidden = true));
      web[0].before(this.nativeSection.el);
    }
    this.browser = new SessionBrowser(app);
    this.browser.onRestore = () => this.backupInput.click();
    this.backupInput.onchange = async () => {
      const file = this.backupInput.files?.[0];
      this.backupInput.value = '';
      if (!file) return;
      try {
        await app.importBackup(file);
        this.close();
      } catch (err) {
        console.error(err);
        app.setStatus('Backup nicht geladen: ' + (err as Error).message);
        this.close();
      }
    };
    this.fileInput.onchange = () => {
      // FileList ist "live" und wird durch value = "" geleert, daher vorher kopieren
      const files = Array.from(this.fileInput.files ?? []);
      if (files.length) app.importFiles(files);
      this.fileInput.value = '';
      this.close();
    };

    const q = <T extends HTMLElement>(s: string) => this.el.querySelector(s) as T;
    this.el.addEventListener('pointerdown', (e) => e.target === this.el && this.close());
    q('.panel-close').onclick = () => this.close();
    const name = q<HTMLInputElement>('[name=name]');
    const bpm = q<HTMLInputElement>('[name=bpm]');
    const beats = q<HTMLSelectElement>('[name=beats]');
    const auto = q<HTMLInputElement>('[name=auto]');
    const lat = q<HTMLInputElement>('[name=latency]');
    const countIn = q<HTMLInputElement>('[name=countin]');
    const wavBits = q<HTMLSelectElement>('[name=wavbits]');
    wavBits.onchange = () => (app.wavBits = Number(wavBits.value) as WavBits);
    const buffer = q<HTMLSelectElement>('[name=buffer]');
    buffer.onchange = () => {
      saveBufferSize(buffer.value as BufferSize);
      this.sync();
    };
    countIn.onchange = () => ((app.project.countIn = countIn.checked), app.changed());
    const monitor = q<HTMLSelectElement>('[name=monitor]');
    monitor.onchange = () => app.setMonitorMode(monitor.value as MonitorMode);
    name.onchange = () => ((app.project.name = name.value.trim() || 'Session'), app.changed());
    bpm.onchange = () => {
      const n = Number(bpm.value);
      if (n >= 30 && n <= 300) void app.setBpm(n).then(() => this.sync());
      else this.sync();
    };
    beats.onchange = () => ((app.project.beatsPerBar = Number(beats.value)), app.changed(true));
    auto.onchange = () => {
      app.project.latencyMs = auto.checked ? null : app.latencyMs();
      app.changed();
      this.sync();
    };
    lat.onchange = () => {
      app.project.latencyMs = Math.max(0, Number(lat.value) || 0);
      app.changed();
      this.sync();
    };
    this.el.addEventListener('click', async (e) => {
      const act = (e.target as HTMLElement).closest('button')?.dataset.act;
      if (act === 'import') this.fileInput.click();
      else if (act === 'reload') {
        // Laufende Aufnahme nicht abschneiden; die Session ist gespeichert
        if (app.engine.recording) return;
        await app.save();
        location.reload();
      }
      else if (act === 'backup') {
        this.close();
        await app.exportBackup();
      } else if (act === 'restore') this.backupInput.click();
      else if (act === 'persist') {
        await app.ensurePersistent();
        await this.showStorage(true);
      }
      else if (act === 'bounce') {
        this.close();
        await app.exportWav();
      } else if (act === 'sessions') {
        this.close();
        await this.browser.open();
      } else if (act === 'new') {
        const name = await askName('Neue Session', 'Neue Session');
        if (name === null) return;
        this.close();
        await app.newSession(name);
      } else if (act === 'saveas') {
        const names = (await app.listSessions()).map((s) => s.name);
        const name = await askName('Session speichern unter', copyName(app.project.name, names));
        if (name === null) return;
        this.close();
        await app.saveSessionAs(name);
      } else if (act === 'measure') {
        const out = q('.measure-result');
        out.textContent = 'Messe… bitte ruhig sein.';
        try {
          await app.engine.resume();
          const ms = await app.engine.measureLatency();
          if (ms === null) out.textContent = 'Keine Klicks erkannt. Lauter stellen und nochmal versuchen.';
          else {
            app.project.latencyMs = ms;
            app.changed();
            out.textContent = `Gemessen: ${ms} ms (übernommen)`;
          }
        } catch (err) {
          out.textContent = 'Fehler: ' + (err as Error).message;
        }
        this.sync();
      }
    });
  }

  /** Nur in der Desktop-App */
  private nativeSection: NativeAudioSection | null = null;

  open(): void {
    this.sync();
    void this.nativeSection?.open();
    void this.showStorage(false);
    this.el.classList.remove('hidden');
  }

  close(): void {
    this.el.classList.add('hidden');
  }

  private async showStorage(asked: boolean): Promise<void> {
    const el = this.el.querySelector('.storage-info')!;
    const btn = this.el.querySelector<HTMLButtonElement>('[data-act=persist]')!;
    const st = await storageStatus();
    btn.hidden = !st.supported || st.persisted;
    const used = st.usage !== null ? ` Belegt: ${formatBytes(st.usage)}` + (st.quota ? ` von ${formatBytes(st.quota)}.` : '.') : '';
    if (!st.supported) el.textContent = `Dieser Browser kann dauerhaften Speicher nicht zusichern. Regelmäßig ein Backup speichern.${used}`;
    else if (st.persisted) el.textContent = `✓ Speicher ist dauerhaft: der Browser löscht die Session nicht von selbst.${used}`;
    else
      el.textContent =
        (asked ? 'Der Browser hat abgelehnt. ' : '⚠ Speicher ist nicht dauerhaft: Android kann die Session bei Platzmangel löschen. ') +
        `Abhilfe: FastDAW über das Browser-Menü als App installieren, dann erneut versuchen. Bis dahin Backups speichern.${used}`;
  }

  /** Öffnet direkt den Datei-Dialog (z.B. vom Edit-Fenster aus). */
  pickFiles(): void {
    this.fileInput.click();
  }

  private sync(): void {
    const p = this.app.project;
    const q = <T extends HTMLElement>(s: string) => this.el.querySelector(s) as T;
    q<HTMLInputElement>('[name=name]').value = p.name;
    q<HTMLInputElement>('[name=bpm]').value = String(p.bpm);
    q<HTMLSelectElement>('[name=beats]').value = String(p.beatsPerBar);
    q<HTMLSelectElement>('[name=wavbits]').value = String(this.app.wavBits);
    const size = loadBufferSize();
    q<HTMLSelectElement>('[name=buffer]').value = size;
    const pending = size !== this.app.engine.bufferSize;
    q<HTMLButtonElement>('[data-act=reload]').hidden = !pending;
    const ms = Math.round(this.app.engine.outputLatency * 1000);
    const drops = this.app.engine.dropouts.total;
    q('.buffer-info').textContent = pending
      ? 'Wirkt nach dem Neuladen der App. Die Session bleibt erhalten.'
      : `Ausgangslatenz ${ms} ms.` +
        (drops > 0 ? ` ⚠ ${drops} Aussetzer beim letzten Abspielen: größeren Puffer wählen.` : '') +
        ' Knackt es bei vielen Spuren, den Puffer größer stellen.';
    q<HTMLInputElement>('[name=countin]').checked = p.countIn;
    q<HTMLSelectElement>('[name=monitor]').value = this.app.engine.monitorMode;
    q<HTMLInputElement>('[name=auto]').checked = p.latencyMs === null;
    const lat = q<HTMLInputElement>('[name=latency]');
    lat.value = String(this.app.latencyMs());
    lat.disabled = p.latencyMs === null;
  }
}
