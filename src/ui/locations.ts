// Memory Locations: Liste aller Marker und Abschnitte zum Springen, Umbenennen und Löschen.
import type { App } from '../app';
import { SECTION_PRESETS, cycleColor, formatBBT, sortMarkers, sortSections } from '../timeline';
import { DELETE, renameDialog } from './rename';

export class LocationsPanel {
  readonly el: HTMLElement;
  private list: HTMLElement;
  private loopInfo: HTMLElement;

  constructor(private app: App) {
    this.el = document.createElement('div');
    this.el.className = 'panel-backdrop hidden';
    this.el.innerHTML = `
      <div class="panel">
        <div class="panel-title">MEMORY LOCATIONS <button class="panel-close" aria-label="Schließen">✕</button></div>
        <div class="loc-actions">
          <button class="hw-flat" data-act="marker">+ Marker</button>
          <button class="hw-flat" data-act="section">+ Abschnitt aus Loop</button>
        </div>
        <div class="loc-loop"><span></span><button class="hw-flat" data-act="clear-loop">Loop löschen</button></div>
        <div class="loc-list"></div>
        <p class="hint">Im Lineal: Bereich in der Taktzeile aufziehen = Loop-Bereich, Enden ziehen zum Anpassen.
          Marker antippen springt hin, Abschnitt antippen wählt ihn als Loop. Lange drücken: umbenennen oder löschen,
          auf einer leeren Stelle im Marker-Lineal: Marker dort setzen. Marker lassen sich verschieben.</p>
      </div>`;
    this.list = this.el.querySelector('.loc-list')!;
    this.loopInfo = this.el.querySelector('.loc-loop span')!;
    this.el.addEventListener('pointerdown', (e) => e.target === this.el && this.close());
    this.el.querySelector<HTMLButtonElement>('.panel-close')!.onclick = () => this.close();
    this.el.addEventListener('click', (e) => void this.onClick(e));
    app.subscribe(() => {
      if (!this.el.classList.contains('hidden')) this.sync();
    });
  }

  open(): void {
    this.sync();
    this.el.classList.remove('hidden');
  }

  close(): void {
    this.el.classList.add('hidden');
  }

  private async onClick(e: Event): Promise<void> {
    const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('button');
    if (!btn) return;
    const { app } = this;
    const p = app.project;
    const act = btn.dataset.act;
    const id = btn.closest<HTMLElement>('.loc-row')?.dataset.id;
    const marker = p.markers.find((m) => m.id === id);
    const section = p.sections.find((s) => s.id === id);
    if (act === 'marker') app.addMarker();
    else if (act === 'section') {
      if (!p.loop) return app.setStatus('Erst einen Bereich im Lineal aufziehen');
      const name = await renameDialog('Abschnitt aus Loop-Bereich', '', { maxLength: 24, presets: SECTION_PRESETS, mixedCase: true });
      if (typeof name === 'string') app.addSection(name);
    } else if (act === 'clear-loop') app.setLoop(null);
    else if (act === 'go') {
      if (marker) app.locate(marker.time);
      else if (section) app.selectSection(section);
      this.close();
    } else if (act === 'color' && section) {
      section.color = cycleColor(section.color);
      app.changed();
    } else if (act === 'edit' && (marker || section)) {
      const item = (marker ?? section)!;
      const v = await renameDialog(marker ? 'Marker umbenennen' : 'Abschnitt umbenennen', item.name, {
        maxLength: 24,
        deletable: true,
        mixedCase: true,
      });
      if (v === DELETE) {
        if (marker) app.removeMarker(marker.id);
        else app.removeSection(section!.id);
      } else if (v) {
        item.name = v;
        app.changed();
      }
    }
  }

  private sync(): void {
    const p = this.app.project;
    const bbt = (t: number) => formatBBT(t, p.bpm, p.beatsPerBar);
    this.loopInfo.textContent = p.loop ? `Loop ${bbt(p.loop.start)} – ${bbt(p.loop.end)}` : 'Kein Loop-Bereich';
    this.el.querySelector<HTMLButtonElement>('[data-act=clear-loop]')!.disabled = !p.loop;
    this.el.querySelector<HTMLButtonElement>('[data-act=section]')!.disabled = !p.loop;
    type Row = { id: string; time: number; html: string };
    const rows: Row[] = [
      ...sortMarkers(p.markers).map((m) => ({
        id: m.id,
        time: m.time,
        html: `<button class="loc-swatch marker" disabled aria-label="Marker"></button>
          <button class="loc-go" data-act="go"><b></b><small>${bbt(m.time)}</small></button>`,
      })),
      ...sortSections(p.sections).map((s) => ({
        id: s.id,
        time: s.start,
        html: `<button class="loc-swatch" data-act="color" style="--sc:${s.color}" aria-label="Farbe wechseln" title="Farbe wechseln"></button>
          <button class="loc-go" data-act="go"><b></b><small>${bbt(s.start)} – ${bbt(s.end)}</small></button>`,
      })),
    ].sort((a, b) => a.time - b.time);
    this.list.innerHTML = rows.length ? '' : '<div class="loc-empty">Noch keine Marker oder Abschnitte.</div>';
    for (const r of rows) {
      const row = document.createElement('div');
      row.className = 'loc-row';
      row.dataset.id = r.id;
      row.innerHTML = `${r.html}<button class="loc-icon" data-act="edit" aria-label="Bearbeiten" title="Umbenennen / löschen">✎</button>`;
      const name = p.markers.find((m) => m.id === r.id)?.name ?? p.sections.find((s) => s.id === r.id)?.name ?? '';
      row.querySelector('b')!.textContent = name;
      this.list.append(row);
    }
  }
}
