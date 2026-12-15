import './styles.css';
import { App } from './app';
import { EditWindow } from './ui/edit';
import { MixWindow } from './ui/mix';
import { FxPanel } from './ui/fx';
import { LocationsPanel } from './ui/locations';
import { SessionPanel } from './ui/session';
import { TransportBar } from './ui/transport';
import { confirmDialog } from './ui/confirm';
import { installTouchLog } from './ui/touchlog';
import { RecView } from './ui/recview';
import { LocalHost, MasteringConsole } from './ui/console';
import { FrameLoop } from './ui/frameloop';
import { hasSignal } from './audio/meter';
import { ConsoleLink, bootConsoleWindow, openConsoleWindow } from './ui/consolelink';
import { isPortrait, onPortraitChange } from './ui/portrait';
import { nativeEngine, prepareEngine } from './audio/create';
import { isDesktop } from './audio/native/bridge';
import { mountLatencyBadge } from './audio/native/panel';
import { PianoRoll } from './ui/pianoroll';
import { FileBrowser } from './ui/filebrowser';

async function boot(): Promise<void> {
  // Desktop-App: zweites Fenster nur mit der Mastering-Konsole
  if (new URLSearchParams(location.search).has('console') && isDesktop()) {
    await bootConsoleWindow(document.getElementById('app')!);
    return;
  }
  // Desktop-App: native Engine abfragen, bevor die App ihre Engine anlegt
  await prepareEngine();
  const app = new App();
  await app.init();

  // Für Debugging in der Browser-Konsole
  (window as unknown as { fastdaw: App }).fastdaw = app;

  const root = document.getElementById('app')!;
  const edit = new EditWindow(app);
  const mix = new MixWindow(app);
  const session = new SessionPanel(app);
  const locations = new LocationsPanel(app);
  edit.onLocations = () => locations.open();
  // FX-Rack: aus Kanalzug und Spurkopf erreichbar, darum außerhalb beider Fenster
  const fx = new FxPanel(app);
  edit.onFx = mix.onFx = (id) => fx.open(id);
  const transport = new TransportBar(app, {
    zoom: (f) => edit.zoom(f),
    menu: () => session.open(),
    console: () => (mastering.isOpen ? mastering.close() : mastering.open()),
    consoleOpen: () => mastering.isOpen,
  });
  const rec = new RecView(app);
  // Mastering-Konsole: liegt bildschirmfüllend über allem außer FX-Rack und Dialogen
  const consoleHost = new LocalHost(app, () => fx.open('master'));
  // Desktop-App: Konsole auch als eigenes Fenster (zweiter Bildschirm)
  const link = isDesktop() ? new ConsoleLink(app, consoleHost, () => fx.open('master')) : null;
  const mastering = new MasteringConsole(consoleHost, {
    detach: link ? () => void openConsoleWindow((msg) => app.setStatus(`Mastering-Fenster: ${msg}`, true)) : undefined,
  });
  mix.onConsole = () => mastering.open();
  const roll = new PianoRoll(app);
  edit.onPianoRoll = (id) => roll.open(id);
  roll.onClose = () => app.emit(true);
  mastering.onClose = () => transport.render();
  const main = document.createElement('main');
  // Dateibrowser: Seitenteil im Edit-Fenster, Dateien von dort auf die Spuren ziehen
  const files = new FileBrowser(app, {
    dropTarget: (x, y, d) => edit.dropTarget(x, y, d),
    clearDrop: () => edit.clearDrop(),
    layout: () => {
      main.classList.toggle('files-open', files.isOpen && app.ui.view === 'edit');
      edit.setFilesOpen(files.isOpen);
    },
  });
  edit.onFiles = () => files.toggle();
  main.append(edit.el, mix.el, rec.el, files.el);
  if (files.wasOpen) void files.open();
  root.append(transport.el, main, mastering.el, roll.el, fx.el, session.el, session.browser.el, locations.el);

  let lastView = '';
  const render = (structural: boolean) => {
    // Die Aufnahme-Ansicht gibt es nur hochkant: beim Drehen ins Querformat zurück ins Edit-Fenster
    if (app.ui.view === 'rec' && !isPortrait()) app.ui.view = 'edit';
    transport.render();
    edit.el.classList.toggle('hidden', app.ui.view !== 'edit');
    mix.el.classList.toggle('hidden', app.ui.view !== 'mix');
    rec.el.classList.toggle('hidden', app.ui.view !== 'rec');
    // Der Dateibrowser gehört zum Edit-Fenster: im Mixer und in der Aufnahme-Ansicht ausblenden
    files.el.classList.toggle('away', app.ui.view !== 'edit');
    main.classList.toggle('files-open', files.isOpen && app.ui.view === 'edit');

    const viewChanged = lastView !== app.ui.view;
    // Vorhören endet, wenn das Edit-Fenster (und mit ihm der Browser) verschwindet
    if (viewChanged && app.ui.view !== 'edit') files.stopPreview();
    lastView = app.ui.view;
    if (app.ui.view === 'edit') {
      if (structural || viewChanged) edit.render();
      else edit.updateCursor();
    }
    // Der Mixer zeichnet nur, wenn er zu sehen ist (beim Umschalten kommt er auf Stand). Sonst
    // kostet jede Faderbewegung im Edit-Fenster ein komplettes Mixer-Rendern aller Kanalzüge.
    else if (app.ui.view === 'mix') mix.render();
    else rec.render();
    mastering.render();
    roll.render();
    fx.render();
  };
  app.subscribe(render);
  render(true);
  // Hoch/quer gedreht: Spurköpfe und Spurhöhen im Edit-Fenster hängen davon ab
  onPortraitChange(() => requestAnimationFrame(() => app.emit(true)));

  // Eine Animationsschleife für Zähler, Playhead und alle Meter. Sie schläft, wenn nichts läuft
  // und niemand bedient (ui/frameloop.ts): spart in Ruhe den größten Teil der Rechenzeit.
  const e = app.engine;
  const frames = new FrameLoop(
    (dt) => {
      app.autoTick();
      app.tickLoudness();
      // Die Mastering-Konsole deckt alles ab (auch die Transportleiste): darunter nichts zeichnen
      if (roll.isOpen) roll.tick();
      else if (!mastering.isOpen) {
        transport.tick();
        if (app.ui.view === 'edit') edit.tick(dt);
        else if (app.ui.view === 'mix') mix.tick(dt);
        else rec.tick(dt);
      }
      mastering.tick(dt);
      link?.tick();
      fx.tick(dt);
    },
    () =>
      e.playing ||
      e.recording ||
      e.micOpen ||
      e.measuring ||
      app.automationWriting ||
      !!link?.active ||
      hasSignal(e.masterMeters[0]) ||
      hasSignal(e.masterMeters[1]),
  );
  app.subscribe(() => frames.wake());
  frames.onError = (e) => app.reportError(e);
  // Fehler sichtbar machen (die Desktop-App hat keine Konsole) und weiterzeichnen
  app.onError = (status) => {
    transport.showStatus(status);
    frames.wake();
  };
  window.addEventListener('error', (ev) => {
    // Harmlose Browser-Meldung (Layout im selben Bild nachgeholt), kein Fehler der App
    if (/ResizeObserver loop/.test(ev.message)) return;
    app.reportError(ev.error ?? ev.message);
  });
  window.addEventListener('unhandledrejection', (ev) => app.reportError(ev.reason));
  const wake = () => frames.wake();
  for (const type of ['pointerdown', 'pointermove', 'wheel', 'keydown', 'resize', 'visibilitychange']) window.addEventListener(type, wake, { passive: true, capture: true });
  // Scrollen (Mixer-Bank, Edit-Fenster) und Drehen des Geräts: Meter der neu sichtbaren Spuren zeichnen
  document.addEventListener('scroll', wake, { passive: true, capture: true });
  frames.wake();

  // Aufnahmen erst nach dem ersten Bild laden, damit die App sofort bedienbar aussieht. Danach
  // nachsehen, ob eine Aufnahme durch Absturz oder beendeten Tab nicht fertig wurde.
  void app.loadAudio().then(async () => {
    const take = await app.pendingTake();
    if (!take) return;
    const secs = take.channels[0].length / take.info.sampleRate;
    const when = new Date(take.info.startedAt).toLocaleString('de-DE', { dateStyle: 'short', timeStyle: 'short' });
    const detail = `${secs.toFixed(1)} s auf „${take.info.trackName}“ vom ${when} wurden nicht fertig gespeichert (Absturz oder App beendet). Abbrechen verwirft die Aufnahme.`;
    if (await confirmDialog('Aufnahme wiederherstellen?', detail, { ok: 'Wiederherstellen' })) await app.restoreTake(take);
    else await app.discardTake();
  });

  installTouchLog();

  const ne = nativeEngine(app.engine);
  if (ne) {
    mountLatencyBadge(ne);
    document.documentElement.classList.add('desktop-app');
  }

  // Browser erlauben Audio erst nach einer Nutzeraktion
  const unlock = () => app.engine.resume();
  window.addEventListener('pointerdown', unlock, { once: true });
  window.addEventListener('keydown', unlock, { once: true });

  // Undo: alles, was während einer Zeigergeste passiert (Fader ziehen, Clip schieben), ist ein Schritt.
  // Losgelassen wird erst nach den Handlern des Elements, darum der Timeout.
  const pointers = new Set<number>();
  const pointerEnd = (e: PointerEvent) => {
    if (pointers.delete(e.pointerId)) setTimeout(() => app.releaseHistory(), 0);
  };
  window.addEventListener(
    'pointerdown',
    (e) => {
      if (pointers.has(e.pointerId)) return;
      pointers.add(e.pointerId);
      app.holdHistory();
    },
    true,
  );
  window.addEventListener('pointerup', pointerEnd, true);
  window.addEventListener('pointercancel', pointerEnd, true);
  // Geht ein Loslassen verloren (Finger verlässt das Fenster), bleibt die History nicht hängen
  window.addEventListener('blur', () => {
    for (const id of [...pointers]) {
      pointers.delete(id);
      app.releaseHistory();
    }
  });

  // Tastenkürzel (für Tablet mit Tastatur / Desktop), angelehnt an Pro Tools
  window.addEventListener('keydown', (e) => {
    const tag = (e.target as HTMLElement).tagName;
    if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
    if (session.browser.isOpen) return;
    const mod = e.ctrlKey || e.metaKey;
    if (mod && e.key.toLowerCase() === 'o') {
      // Open Session wie Strg+O in Pro Tools
      e.preventDefault();
      void session.browser.open();
    } else if (mod && e.key.toLowerCase() === 'z') {
      e.preventDefault();
      if (e.shiftKey) app.redo();
      else app.undo();
    } else if (mod && e.key.toLowerCase() === 'y') {
      e.preventDefault();
      app.redo();
    } else if (e.code === 'Space') {
      e.preventDefault();
      app.togglePlay();
    } else if (mod && e.key === '=') {
      e.preventDefault();
      app.ui.view = app.ui.view === 'edit' ? 'mix' : 'edit';
      app.emit(true);
    } else if (mod && e.altKey && e.code === 'KeyK') {
      // Mastering-Konsole auf/zu
      e.preventDefault();
      if (mastering.isOpen) mastering.close();
      else mastering.open();
    } else if (e.key === 'Escape' && mastering.isOpen && !fx.isOpen) {
      mastering.close();
    } else if (mod && e.altKey && e.code === 'KeyM') {
      // Narrow Mix wie Strg+Alt+M (Cmd+Option+M) in Pro Tools
      e.preventDefault();
      mix.toggleNarrow();
    } else if (mod && e.key.toLowerCase() === 'e') {
      e.preventDefault();
      app.splitAtCursor();
    } else if (mod && e.key.toLowerCase() === 'd') {
      // Duplicate wie Cmd/Strg+D in Pro Tools
      e.preventDefault();
      app.duplicateSelected();
    } else if (e.altKey && !mod && e.code === 'KeyB') {
      // Dateibrowser (wie der Workspace in Pro Tools); gehört zum Edit-Fenster
      e.preventDefault();
      if (app.ui.view !== 'edit') {
        app.ui.view = 'edit';
        if (!files.isOpen) void files.open();
        app.emit(true);
      } else files.toggle();
    } else if (e.altKey && !mod && e.code === 'KeyI') {
      // Mithören über den Kanalzug an/aus (Input Monitoring)
      e.preventDefault();
      app.toggleMonitor();
    } else if (e.altKey && e.code === 'KeyR') {
      // Repeat wie Alt+R in Pro Tools
      e.preventDefault();
      void edit.repeatDialog();
    } else if (e.key === 'Delete' || e.key === 'Backspace') {
      app.deleteSelectedClip();
    } else if (e.key === 'Enter' || e.key === 'Home') {
      app.rewindToStart();
    } else if (e.key.toLowerCase() === 'r' && !mod) {
      app.toggleRecord();
    } else if (e.key.toLowerCase() === 'l' && !mod) {
      app.toggleLoop();
    } else if (e.key.toLowerCase() === 'm' && !mod) {
      app.addMarker();
    } else if (e.key === ',' || e.key === '.') {
      app.jumpLocation(e.key === '.' ? 1 : -1);
    }
  });

  // Dateien per Drag & Drop importieren (Desktop/Tablet)
  main.addEventListener('dragover', (e) => e.preventDefault());
  main.addEventListener('drop', (e) => {
    e.preventDefault();
    if (e.dataTransfer?.files.length) app.importFiles(Array.from(e.dataTransfer.files));
  });

  // Beim Verlassen sofort speichern
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') app.save();
  });

  // Die Desktop-App bringt ihre Dateien selbst mit: kein Service Worker, keine Update-Hinweise
  if ('serviceWorker' in navigator && import.meta.env.PROD && !isDesktop()) {
    navigator.serviceWorker.register('./sw.js').catch((e) => console.warn('Service Worker:', e));
    // Android holt eine installierte App oft nur aus dem Hintergrund zurück, statt sie neu zu
    // starten: dann beim Zurückkommen nachsehen, ob es eine neue Version gibt, und Bescheid sagen
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') void checkForUpdate(app);
    });
  }
}

let lastUpdateCheck = 0;

/** Vergleicht das Haupt-Skript der veröffentlichten index.html mit dem laufenden. */
async function checkForUpdate(app: App): Promise<void> {
  if (Date.now() - lastUpdateCheck < 60_000) return;
  lastUpdateCheck = Date.now();
  const running = document.querySelector<HTMLScriptElement>('script[type=module][src*="assets/index-"]')?.src.match(/assets\/index-[^/]+\.js/)?.[0];
  if (!running) return;
  try {
    const html = await (await fetch('./', { cache: 'no-store' })).text();
    const latest = html.match(/assets\/index-[^"']+\.js/)?.[0];
    if (latest && latest !== running) app.setStatus('Neue Version da: App schließen und neu öffnen', true);
  } catch {
    // offline: egal
  }
}

boot();
