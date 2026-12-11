// LEARN des DENOISER: Modul lernt das Rauschen, solange LEARN an ist und Signal durchläuft. Beendet
// wird mit einem zweiten Druck auf LEARN oder automatisch beim Stoppen des Transports (auf dem Handy
// verdeckt das Rack-Fenster die Transporttasten: LEARN drücken, Fenster zu, Pause abspielen, Stop).
// Das Modul rechnet das Rauschbild beim Beenden selbst aus und benutzt es sofort; hier wird es aus
// der Engine (Worklet bzw. Rust) abgeholt und in den versteckten Reglern des Moduls gespeichert.
import type { App } from '../app';
import { DN_BANDS, profileKey, profileOf } from '../audio/denoisedsp';
import type { FxUnit } from './types';

/** Module eines Racks: Spur-ID, 'aux:<n>' oder 'master' */
export function rackUnits(app: App, host: string): FxUnit[] | undefined {
  if (host === 'master') return app.project.master.fx;
  if (host.startsWith('aux:')) return app.project.returns[Number(host.slice(4))]?.fx;
  return app.track(host)?.fx;
}

const learning = (u: FxUnit) => u.type === 'denoise' && u.params.learn >= 0.5;

/** LEARN eines Moduls einschalten */
export function startLearn(app: App, u: FxUnit): void {
  u.params.learn = 1;
  u.on = true;
  app.changed(true);
  app.setStatus(
    app.engine.playing
      ? 'DENOISER lernt: Stelle mit nur Rauschen laufen lassen, dann LEARN oder Stop drücken'
      : 'DENOISER lernt: eine Stelle mit nur Rauschen abspielen (Pause), dann LEARN oder Stop drücken',
  );
}

/** Alle lernenden Module beenden (Transport gestoppt) */
export function finishAllLearning(app: App): void {
  const hosts = [...app.project.tracks.map((t) => t.id), ...app.project.returns.map((_, i) => `aux:${i}`), 'master'];
  for (const host of hosts) for (const u of rackUnits(app, host) ?? []) if (learning(u)) finishLearn(app, host, u.id);
}

/** LEARN beenden und das gelernte Rauschbild abholen */
export function finishLearn(app: App, host: string, unitId: string): void {
  const u = rackUnits(app, host)?.find((x) => x.id === unitId);
  if (!u) return;
  const had = profileOf(u.params) !== null;
  u.params.learn = 0;
  u.params.mode = 1;
  app.changed();
  const until = performance.now() + 3000;
  const poll = () => {
    const got = app.engine.fxLearned(host, unitId);
    const unit = rackUnits(app, host)?.find((x) => x.id === unitId);
    if (!unit) return;
    if (got && got.length === DN_BANDS) {
      got.forEach((v, k) => (unit.params[profileKey(k)] = v));
      unit.params.prof = 1;
      unit.params.mode = 1;
      app.changed();
      app.setStatus('DENOISER: Rauschen gelernt');
      return;
    }
    if (performance.now() < until) {
      setTimeout(poll, 100);
      return;
    }
    if (!had) {
      unit.params.mode = 0;
      app.changed();
    }
    app.setStatus('DENOISER: kein Rauschen gehört. LEARN drücken, eine Pause mit Rauschen abspielen, dann LEARN oder Stop drücken');
  };
  setTimeout(poll, 60);
}
