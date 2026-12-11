# FastDAW

Eine schlichte Oldschool-DAW für den Browser, gebaut mit TypeScript und der Web Audio API.
Gedacht in erster Linie für Android (Querformat, Touch), läuft aber in jedem aktuellen Chromium/Firefox.
Optik: klassische DAW um 2005 im Edit-Fenster und eine analoge Studiokonsole im Mix-Fenster.

![Mix-Fenster](docs/mix-tablet.png)

## Starten

```bash
npm install
npm run dev      # Entwicklungsserver, auch im LAN erreichbar (--host)
npm run build    # Typecheck + Produktions-Build nach dist/
npm run preview  # Build lokal testen
npm run check    # Lint, Typecheck, Unit-Tests
npm run e2e      # End-to-End-Tests (einmalig vorher: npx playwright install chromium)
```

### End-to-End-Tests

`e2e/` spielt komplette Songs im Handy-Querformat (780×360, Touch) mit Playwright durch, gegen den
Produktions-Build (`vite preview`). Bedient wird wie am Handy: Tasten antippen, Fader, Knöpfe und Clips
per Touch-Geste ziehen. Jeder Schritt wird am Modell und am exportierten WAV nachgemessen (Pegel,
Frequenz, Hall-Ausklang, kein Clipping, kein NaN). Das Mikrofon ist der Fake-Eingang von Chromium (Piepser).

| Datei | Song |
| --- | --- |
| `record-edit.spec.ts` | Neue Session, Import, Aufnahme, Trennen, Grid-Verschieben, Fade, Clip-Gain, DUP, Löschen, Undo/Redo, Reload, Export |
| `mix.spec.ts` | Solo, Fader (Pegel = Fader-Wert), EQ-Hochpass, Kompressor, Rack (TUBE), Send auf PLATE (Ausklang), Mute |
| `automation-routing.spec.ts` | Automation WRITE/READ, Gruppen, Routing-Ordner, Bounce in Place, Loop/Marker, reproduzierbarer Export |
| `sessions.spec.ts` | Speichern unter, Session-Browser, Reload, Backup speichern/laden, Löschen mit geteilten Aufnahmen |
| `takes.spec.ts` | Loop-Aufnahme mit drei Takes, Comp per Wischen und Antippen, Undo, Take löschen, Reload |
| `big-session.spec.ts` | 24 Spuren, alle 10 Rack-Effekte über die Auswahlliste, Limiter, Wiedergabe und Export |

Hilfen in `e2e/fixtures.ts` (`daw.drag`, `daw.fader`, `daw.turn`, `daw.bounceToDisk` …), WAV-Erzeugung und
-Messung in `e2e/wav.ts`. Fehler in der Seite (Exceptions, `console.error`) lassen jeden Test scheitern.

Zum Testen auf dem Handy: `npm run dev` starten und die angezeigte Netzwerk-Adresse auf dem Android-Gerät öffnen.
Für Mikrofonzugriff verlangt Chrome HTTPS oder `localhost`. Im LAN geht das am einfachsten über
`chrome://inspect` → Port Forwarding (Port 5173 auf `localhost:5173`) oder über ein HTTPS-Hosting des `dist/`-Ordners.
Über HTTPS lässt sich FastDAW in Chrome als App installieren (PWA, startet im Vollbild und querformatig).

## Online

Jeder Push auf `main` wird automatisch über GitHub Actions gebaut und auf GitHub Pages veröffentlicht:
**https://danielsaam.github.io/FastDAW/**

Pages läuft über HTTPS, damit funktioniert das Mikrofon. Auf Android die Seite in Chrome öffnen und über
das Menü „App installieren“ bzw. „Zum Startbildschirm hinzufügen“ wählen. Dann startet FastDAW im Vollbild.

Einmalig nötig: In den Repo-Einstellungen unter *Settings → Pages → Build and deployment → Source* „GitHub Actions“ auswählen.

Der Vite-Build nutzt relative Pfade (`base: './'`), Manifest und Service Worker ebenfalls. Deshalb läuft der Build
unter `/FastDAW/` genauso wie lokal, ohne extra Konfiguration.

## Desktop-App (Prototyp, Windows und Linux)

Dieselbe Oberfläche läuft auch als Desktop-App ([Tauri](https://tauri.app)), mit einer **nativen
Audio-Engine in Rust** statt Web Audio: kleinere Puffer und damit deutlich weniger Latenz beim Einspielen.

- **Windows:** ASIO (z. B. UAD Volt), sonst WASAPI. Ist ein ASIO-Treiber installiert, wird er automatisch genommen.
- **Linux:** PipeWire (Standard), JACK oder ALSA.
- Treiber, Ein-/Ausgang, Kanäle, Samplerate und Puffer: Session-Menü → *Audio-Engine (Desktop, nativ)*.
- Oben rechts zeigt die App Treiber, Samplerate/Puffer und die Roundtrip-Latenz (RTL) laut Treiber.
- Aufnahmen werden über die Zeitstempel des Treibers ausgerichtet (Ein- plus Ausgangslatenz), Feinabgleich im selben Menü.

Was der Prototyp nativ kann: Clips abspielen (mit Fades, Crossfades, Clip-Gain), Loop, eine Spur aufnehmen
(auch Punch und Loop-Aufnahme), Metronom und Vorzähler, Fader/Pan/Mute/Solo samt Automation, Meter,
Kanal-EQ (BRIT und NASH 32) und Kanal-Kompressor samt GR-Anzeige, das ganze FX-Rack (OPTO, FET, DE-ESSER, GATE, DENOISER, TUBE,
TAPE, PROGRAM EQ, PITCH TUNE, CHORUS ENSEMBLE, TAPE ECHO, PLATE · SPRING; eine Mono-Spur wird hinter CHORUS oder Hall
stereo), dazu der Laufzeitausgleich (TUBE und TAPE verzögern um 192 Samples, PITCH TUNE um
576, DENOISER um 1024, wie im Browser).
Kanalzug und Rack-Module rechnen in Rust dieselben Formeln wie im Browser (Tests gegen Referenzen aus dem Web-Code,
`scripts/strip-fixture.ts`, `scripts/fx-fixture.ts`, für die Web-Audio-Module aus Chromium `scripts/color-fixture.ts` und `scripts/space-fixture.ts`:
Abweichung unter -69 dB). Der Hall faltet ohne Laufzeit (direkter Kopf plus zwei FFT-Stufen, die große über
einen Block verteilt).
Sends A/B (PRE/POST, mit Automation) laufen in die beiden AUX-Returns samt Rack, Fader und Meter. Hall und Echo klingen
nach dem Stoppen aus wie im Browser.
Die Master-Sektion (Bus-Kompressor, Master-Rack, WIDTH, Limiter, MONO) rechnet ebenfalls nativ; Bus-Kompressor und
Limiter sind bitgleich mit dem Browser (`scripts/master-fixture.ts`).

**Export und Bounce in der Desktop-App** rechnen ebenfalls in Rust (`src-tauri/src/audio/offline.rs`): derselbe Mix wie bei
der Wiedergabe, samt Plugins, nur schneller als Echtzeit in einem eigenen Thread (die Wiedergabe läuft weiter). Der Export
bekommt eigene Plugin-Instanzen aus dem gespeicherten Zustand, im Offline-Modus der Plugins (VST3 `kOffline`, CLAP
`render`). Automation (Fader, Pan, Sends) schickt die Oberfläche als Tabelle mit (ein Wert je 256 Samples). Für Plugins
werden bis zu 8 s Ausklang mitgerendert, Stille am Ende fällt weg. Ohne Plugins weicht das Ergebnis weniger als -60 dB
vom Browser-Export ab.

**Mithören mit Effekten** (Session-Menü → *Mithören*, Alt+I oder das IN-Feld am Kanalzug der scharfen Spur): die
scharfe Spur hört ihren Eingang durch EQ, Kompressor, FX-Rack, Sends (Hall auf dem Return) und Fader. *Auto* wie
Auto Input in Pro Tools: im Stillstand und beim Aufnehmen (bei Punch und Loop-Aufnahme nur im Aufnahmebereich) der
Eingang, beim reinen Abspielen die Spur; *Immer* hört nur den Eingang. In der Desktop-App geht der Eingang ohne
zusätzlichen Puffer durch den Mix: unter ASIO reiht die Engine den Ausgang hinter den Eingang ein (asio-sys ruft die
Streams in der Reihenfolge ihres Anlegens), dann kommt zur Treiber-Latenz nichts dazu. Mithören läuft am
Laufzeitausgleich vorbei; nur Module mit eigener Laufzeit auf der Spur (TUBE, TAPE, PITCH TUNE) und im Master
verzögern es. Test über JACK: `cargo test --manifest-path src-tauri/Cargo.toml -- --ignored monitor_latency`.
Im Browser geht es auch, aber mit der Latenz von Web Audio (auf Android oft zu viel zum Einsingen).

![Desktop-App unter Linux: Aufnahme mit Metronom über JACK](docs/desktop-record-linux.png)

**Fremde Plugins (VST3 und CLAP):** Im FX-Rack gibt es in der Desktop-App eine vierte Spalte *PLUGINS*. Die App
sucht in den Standard-Ordnern (Windows: `C:\Program Files\Common Files\VST3` und `…\CLAP`, dazu
`%LOCALAPPDATA%\Programs\Common\…`; Linux: `~/.vst3`, `/usr/lib/vst3`, `~/.clap`, `/usr/lib/clap`, `CLAP_PATH`).
Jede Plugin-Datei wird dabei in einem eigenen Prozess geöffnet (die App startet sich selbst mit `--scan-plugin`),
ein abstürzendes Plugin reißt also nichts mit; das Ergebnis liegt in `plugins.json` im Einstellungs-Ordner, *NEU SUCHEN*
öffnet nur neue oder geänderte Dateien. Plugins gehen auf Spuren, AUX-Returns und den Master, ihr Editor öffnet in einem
eigenen Fenster (Windows: HWND, Linux: X11). Der Zustand des Plugins wird mit dem Projekt gespeichert (Base64 in
`FxUnit.plugin.state`), ihre Laufzeit geht in den Laufzeitausgleich ein. Im Browser bleibt ein Plugin-Modul samt Zustand
im Projekt, ist dort aber überbrückt. Fehlt ein Plugin auf dem Rechner, zeigt das Modul *LÄDT NICHT* und reicht das Signal
durch. Code: `src-tauri/src/plugins/` (`vst3.rs`, `clap.rs`, `scan.rs`, `editor.rs`). Test mit echten Plugins
(`apt install lsp-plugins-vst3 lsp-plugins-clap dragonfly-reverb`):
`cargo test --manifest-path src-tauri/Cargo.toml --lib -- --ignored real_plugins`.
WAV-Export und Bounce in Place enthalten die Plugins (siehe oben).

![Desktop-App unter Linux: VST3-Hall und CLAP-Kompressor im FX-Rack, Editor im eigenen Fenster](docs/desktop-plugins-linux.png)

**Installer:** Bei jedem GitHub-Release baut `.github/workflows/desktop.yml` `.msi`/`.exe` (Windows) und
`.deb`/`.AppImage` (Linux) und hängt sie an das Release. Pull Requests, die Desktop-Teile ändern, legen die
Installer als Artefakt am Workflow-Lauf ab.

**Selbst bauen:** Rust (stable) und unter Linux die Pakete aus dem Workflow, dann

```bash
npm install
npx tauri dev     # Entwicklung (Vite-Server + App)
npx tauri build   # Installer nach src-tauri/target/release/bundle/
```

Aufbau: `src-tauri/src/audio/engine.rs` (Geräte, Streams, Aufnahme), `mix.rs` (Echtzeit-Mischer, ohne
Allokation im Audio-Thread), `src/audio/native/` (Brücke und `NativeEngine`, die von `AudioEngine` erbt).
`src/audio/create.ts` wählt zur Laufzeit: im Browser Web Audio, in der Desktop-App die native Engine.
Loopback-Test über JACK: `jackd -d dummy &` und `cargo test --manifest-path src-tauri/Cargo.toml -- --ignored loopback`.

## Funktionen (MVP)

- **Spuren**: kein festes Limit. **+ Neue Spur** im Edit-Fenster bzw. der **+ KANAL**-Einschub rechts im Mixer legt eine
  Spur an; löschen mit **✕** im Spurkopf oder im Scribble-Strip-Dialog (**Löschen**), jeweils mit Rückfrage wie in
  Pro Tools. Ab 16 Spuren kommt ein Hinweis, dass es auf schwächeren Handys eng werden kann (siehe *Performance*)
- **Undo/Redo**: die beiden Pfeiltasten oben links (in beiden Fenstern) nehmen bis zu 64 Schritte zurück: Clips,
  Aufnahmen, Import, Spuren, Marker, Abschnitte, Loop-Bereich und alle Mixer-Einstellungen (Fader, Pan, Mute, EQ,
  Kompressor, FX-Rack, Master). Eine Fader- oder Knopfbewegung ist ein Schritt. Solo, REC und die Transportschalter
  bleiben wie in Pro Tools außen vor. Die History gilt bis zum Neuladen der Seite
- **Edit-Fenster**: Clips mit Wellenform, Lineal in Takten, Edit-Cursor und Playhead
  - Grabber (Clips verschieben, auch zwischen Spuren) und Selector (Cursor setzen)
  - Slip/Grid, Clip am Cursor trennen, Clip löschen
  - **Raster** wie in Pro Tools: Rasterwert (1/1 … 1/32, Triolen 1/2T … 1/16T) über die Taste rechts neben PUNCH,
    die Wahl schaltet GRID ein. Im Grid-Modus liegen Rasterlinien über den Spuren: Taktstriche kräftig, Zählzeiten
    mittel, Unterteilungen zart; was beim aktuellen Zoom zu eng wäre, wird ausgeblendet. Clip-Anfänge, Cursor,
    Loop-Bereich, Marker und Fade-Enden rasten auf die nächste Linie ein. Beim Ziehen eines Clips zeigt eine orange
    Linie mit Takt|Zählzeit|Ticks, wo er landet. Im Slip-Modus bleiben nur zarte Taktstriche
  - **Duplizieren**: neben dem gewählten Clip erscheinen **DUP** (Kopie direkt dahinter, Strg+D) und **×N**
    (mehrere Kopien hintereinander, Alt+R). Im Grid-Modus wird der Abstand auf volle Rasterschritte aufgerundet,
    so landen Kopien eines kurzen Clips (Hi-Hat) wieder genau auf dem Raster. Die letzte Kopie ist danach gewählt,
    DUP mehrmals tippen setzt die Reihe fort. Was dort lag, wird überschrieben; ein Undo-Schritt pro Aktion.
    Die Automation unter dem Clip (alle Linien der Spur) wird mitkopiert, davor und dahinter bleibt die Linie, wie sie war

  ![Rasterlinien und Einrast-Vorschau beim Ziehen](docs/grid-phone.png)
  - Ein Finger scrollt, zwei Finger zoomen (Pinch), Strg+Mausrad zoomt am Desktop
- **Fades, Crossfades und Clip-Gain** wie in Pro Tools, direkt im Clip:
  - Gewählter Clip hat oben in den Ecken je einen kleinen Fade-Griff: ziehen setzt Fade-In bzw. Fade-Out,
    antippen wechselt die Kurve (LIN, EQ PWR = Equal Power, S-CRV = S-Kurve). Im Grid-Modus rastet das Fade-Ende ein
  - Stößt ein Clip an den nächsten, macht derselbe Griff einen **Crossfade**: zentriert auf die Schnittstelle, beide
    Clips werden dafür in ihr übriges Aufnahmematerial verlängert (fehlt Material auf einer Seite, rutscht er zur
    anderen). Der Crossfade erscheint als Kästchen mit beiden Kurven; seine Eck-Griffe ändern die Länge, antippen
    wechselt die Kurve (Standard: Equal Power). Überlappen sich zwei Clips, wird die Überlappung immer überblendet
  - **Clip-Gain** (−36 … +12 dB) unten links im Clip: hoch/runter ziehen, doppelt tippen = 0 dB. Die Wellenform
    wächst bzw. schrumpft mit, was über Vollaussteuerung ginge, wird rot. Clip-Gain wirkt vor EQ, Kompressor und FX
  - Trennen und Überschreiben behalten die passenden Fades; alles klingt im Export genauso, wird gespeichert und ist
    per Undo rücknehmbar
  - Änderungen an Fades und Crossfades sind während der Wiedergabe **sofort hörbar**: die Clips der Spur werden mit
    12 ms Überblendung neu angesetzt, auch im Loop

  ![Fades, Crossfades und Clip-Gain](docs/fades-phone.png)
- **Timeline** im Stil von Pro Tools: Marker-Lineal über dem Takt-Lineal, links daneben die Tasten
  **+** (Marker), **☰** (Memory Locations), **LOOP** und **PUNCH**
  - **Loop-Bereich**: in der Taktzeile aufziehen (oder mit dem Selector über die Spuren), Enden mit dem Finger ziehen.
    Blau = Auswahl, grün = Loop Playback, rot = Punch. Play zeigt bei aktivem Loop den Loop-Pfeil
  - **Loop Playback** wiederholt den Bereich nahtlos (jeder Durchlauf wird sample-genau geplant), Metronom läuft mit
  - **Punch-In**: Aufnahme nur im Loop-Bereich, mit einem Takt Vorlauf, stoppt am Bereichsende von selbst
  - **Loop-Aufnahme mit Takes**: Aufnahme bei aktivem Loop Playback läuft den Loop-Bereich immer wieder durch
    (ein Takt Vorlauf, die aufnehmende Spur schweigt im Bereich). Jeder Durchlauf wird ein Take (T1, T2 …), der
    letzte vollständige liegt danach auf der Spur. Ein letzter Durchlauf unter 1 s fällt weg
  - **Comping**: Die Takes liegen als Take-Spuren unter der Spur (Spurmenü „Takes zeigen“). Antippen einer
    Take-Spur tauscht den Comp-Abschnitt an dieser Stelle gegen diesen Take, waagerecht Wischen legt genau den
    überstrichenen Bereich (im Grid-Modus auf das Raster) in den Comp, ▲ nimmt den ganzen Take. An jedem Schnitt
    entsteht ein 10-ms-Crossfade. Die Lampe T1/T2 … zeigt, ob ein Take ganz oder teilweise im Comp liegt; was
    davon im Comp liegt, ist gelb umrandet. Der Comp sind normale Clips (Fades, Clip-Gain, Undo, Export wie immer)
  - **Marker** (Memory Locations): an der aktuellen Position setzen, antippen springt hin, ziehen verschiebt,
    lange drücken benennt um oder löscht; lange drücken auf eine leere Stelle setzt dort einen Marker
  - **Abschnitte** (Intro, Strophe, Refrain …) als farbige Bereiche: lange auf den Loop-Bereich drücken oder in den
    Memory Locations „+ Abschnitt aus Loop“. Antippen macht den Abschnitt zum Loop-Bereich
  - alles wird mit Session und Backup gespeichert

  ![Timeline mit Loop, Markern und Abschnitten](docs/timeline-phone.png)
- **Mix-Fenster** im Konsolen-Look: Langhub-Fader mit dB-Skala, Pan-Drehregler, beleuchtete REC/SOLO/MUTE-Tasten,
  analoge VU-Meter mit echter Zeigerballistik und Peak-LED, Scribble-Strips (antippen zum Umbenennen), Master-Sektion
  - Doppeltipp auf Fader/Regler setzt auf 0 dB bzw. Mitte zurück
- **Kanal-EQ** im Stil britischer Konsolen: Hochpass (12 dB/Okt.), LF- und HF-Shelf mit BELL-Taste,
  zwei vollparametrische Mitten (LMF/HMF mit Q), EQ IN, farbcodierte Knöpfe
  - Mini-Frequenzgang im Kanalzug antippen öffnet die große EQ-Ansicht mit ◀ ▶ zum Durchblättern der Kanäle
  - wirkt live, im Bounce to Disk und wird mit Session und Backup gespeichert

  ![Kanal-EQ](docs/eq-phone.png)
- **Kanal-Kompressor** im Stil einer britischen Dynamics-Sektion: Ratio, Threshold, Attack, Release, Make-up,
  DYN IN und GR-LED-Kette (1–20 dB)
  - standardmäßig hinter dem EQ; die Taste **PRE EQ** legt ihn davor. Die Reihenfolge von EQ- und DYN-Modul
    im Kanalzug folgt dem Signalweg
  - DYN-Modul im Kanalzug zeigt die Pegelreduktion, antippen öffnet die große Ansicht mit Kennlinie
  - Auto-Make-up wie bei `DynamicsCompressorNode` üblich, MAKE-UP regelt zusätzlich nach
  - wirkt live, im Bounce to Disk und wird mit Session und Backup gespeichert

  ![Kanal-Kompressor](docs/comp-phone.png)
- **FX-Rack** pro Spur: Insert-Effekte als Module nebeneinander in einem Rack-Rahmen
  - Signalweg: Kanaleingang → EQ/DYN (Reihenfolge per PRE EQ) → **FX-Rack (links nach rechts)** → Fader → Pan
  - FX-Taste neben dem DYN-Modul im Kanalzug bzw. im Spurkopf des Edit-Fensters; die LED leuchtet, wenn
    mindestens ein Modul eingeschaltet ist, die Zahl zeigt die Bestückung
  - **+ EFFEKT** öffnet die Auswahl als bildschirmfüllendes Raster in drei Spalten (Dynamik, EQ, Sättigung &
    Tune, Modulation & Raum); das Rack-Fenster hat auch leer seine volle Höhe
  - bis zu sechs Module, je mit IN-Taste, Grundstellung, Verschieben (◀ ▶) und Entfernen
  - **TAPE 24**: Bandsättigung mit Kopfresonanz und Höhenverlust je nach Bandgeschwindigkeit (7,5 / 15 / 30 ips),
    automatischer Pegelausgleich, die Spulen laufen bei Wiedergabe
  - **TUBE DRIVE**: asymmetrische Röhren-Sättigung mit TONE und MIX (Parallel-Sättigung)
  - **OPTO LEVELER**: Opto-Kompressor mit Lichtzelle, nur GAIN und PEAK REDUCTION plus COMPRESS/LIMIT. Ansprechen
    ~10 ms, Freigabe zweistufig und programmabhängig (die Hälfte in ~60 ms, der Rest je nach Dauer der Kompression
    über Sekunden). Für Gesang und Bass
  - **FET LIMITER**: FET-Kompressor mit 20–800 µs Ansprechzeit, INPUT/OUTPUT, ATTACK und RELEASE von 1 (langsam)
    bis 7 (schnell), Ratio-Tasten 4/8/12/20 und **ALL** (alle Tasten gedrückt: Kennlinie kippt, mehr Verzerrung,
    das typische Pumpen für Drums), dazu MIX für Parallel-Kompression
  - **DE-ESSER**: Sidechain hört die Höhen ab FREQ, THRESH und RANGE; SPLIT senkt nur das Höhenband ab, WIDE das
    ganze Signal; LISTEN gibt das Sidechain-Band aus, um die S-Laute zu finden
  - **NOISE GATE**: THRESH, RANGE (80 dB = ganz zu), ATTACK, HOLD, RELEASE und KEY HPF für den Schlüssel; 4 dB
    Hysterese gegen Flattern, Lampen OPEN/SHUT
  - **DENOISER**: entfernt gleichmäßiges Hintergrundrauschen (Mikro, Vorverstärker, Lüfter, Raum), gedacht für
    leise, nah gesungene Stimmen. **LEARN** drücken, eine Stelle mit nur Rauschen abspielen (Pause vor dem Einsatz),
    dann LEARN noch einmal oder Stop drücken: Das Rauschbild (48 Bänder) wird mit dem Modul gespeichert und im
    Display als Kurve gezeigt, NOISE springt auf PROFIL. Ohne gelerntes Bild schätzt NOISE AUTO das Rauschen
    selbst (Minimum der letzten ~1,2 s je Frequenz). REDUCTION = wie weit das Rauschen höchstens abgesenkt wird
    (10–20 dB klingen natürlicher als alles), THRESHOLD = ab wann etwas als Rauschen gilt, SMOOTH glättet gegen
    zwitschernde Reste ("musical noise"), LISTEN NOISE spielt nur das Entfernte (dort darf keine Stimme sein).
    Technik: STFT 1024/256 mit Wurzel-Hann, beide Kanäle in einer komplexen FFT, Ephraim/Malah-Verstärkung
    ("decision directed") mit weicher Untergrenze. Laufzeit 1024 Samples (Laufzeitausgleich). Für die beste
    Rechenzeit auf dem Handy: Bounce in Place rendert die Spur samt DENOISER offline.
  - **PITCH TUNE**: automatische Tonhöhenkorrektur für Gesang und Rap. KEY als kleine Klaviatur (C … H), SCALE
    CHROM (alle Töne, Tonart egal), DUR, MOLL, HARM (harmonisch Moll), PENTA (Moll-Pentatonik). RETUNE von 0 ms
    (harter Roboter-Effekt, die Stimme springt von Note zu Note) bis 400 ms (dezent, Vibrato bleibt). Grünes LCD
    zeigt die Zielnote, die LED-Kette die Korrektur in Cent. Erkennung per YIN (65–1100 Hz), Verschiebung über
    eine Verzögerungsleitung mit Sprüngen um ganze Perioden (Formanten bleiben). Konsonanten und Atmer laufen
    unverändert durch. Feste Laufzeit 576 Samples (12 ms), die der Laufzeitausgleich übernimmt
  - **CHORUS ENSEMBLE**: Eimerketten-Chorus, links/rechts gegenphasig; MODE I (eine Stimme), II (zwei), ENS (drei
    Stimmen um 120° versetzt plus Flimmern), AGE macht ihn dunkler und etwas gesättigt; die Lampe pulsiert mit RATE
  - Dynamik-Module haben ein **Meter auf der Frontplatte**, das live die Pegelreduktion zeigt (Zeigerinstrument bei
    OPTO und FET, LED-Kette bei DE-ESSER und GATE). Sie rechnen im selben AudioWorklet wie Bus-Kompressor und Limiter
  - überbrückte Module werden aus der Kette genommen und kosten keine Rechenzeit
  - wirkt live, im Bounce to Disk und wird mit Session und Backup gespeichert

  ![FX-Rack](docs/fx-phone.png)

  ![OPTO, FET, CHORUS](docs/fx-dynamics-phone.png)

  ![DE-ESSER, GATE](docs/fx-deess-gate-phone.png)

  ![PITCH TUNE](docs/fx-tune-phone.png)

  ![DENOISER](docs/fx-denoise-phone.png)
- **Master-Sektion** im Master-Kanalzug, Stufen in Signalfluss-Reihenfolge:
  Summe → **BUS COMP** → **FX-Rack** → **WIDTH** → Master-Fader → **LIMIT** → Meter/Export → MONO → Lautsprecher
  - **Bus-Kompressor** im Stil der klassischen Konsolen-Bus-Kompressoren: Ratio 2/4/10, Attack 0,1–30 ms,
    Release 0,1/0,3/0,6/1,2 s und AUTO (programmabhängig: schnell nach kurzen Spitzen, langsam nach Dauerkompression),
    Threshold, Make-up, stereo-gekoppelt, GR-Zeigerinstrument im Kanalzug und groß in der Master-Ansicht
  - **FX-Rack auf der Summe** (dieselben Module wie auf den Spuren), dazu neu **PROGRAM EQ**: Röhren-Programm-EQ mit
    Bass-Boost/Atten (20/30/60/100 Hz, inkl. Boost-und-Atten-Trick), Höhen-Boost mit Bandbreite und Höhen-Absenkung;
    doppelt breite Frontplatte, steht auch auf den Spuren zur Verfügung
  - **Stereobreite** über Mitte/Seite von MONO (0 %) bis doppelt breit (200 %)
  - **MONO**-Abhörschalter: nur Lautsprecher, nicht in Meter und Export, wird nicht gespeichert
  - **Limiter** mit Vorausschau (1,5 ms) und GAIN/CEILING: nichts kommt über die Decke, im Export garantiert
  - **Peak/RMS-LED-Ketten** neben dem Master-Fader (Balken = RMS, Einzel-LED = Spitze mit Haltezeit) und je eine
    **CLIP**-LED, die bis zum Antippen leuchtet; Meter und VUs zeigen genau das, was exportiert wird
  - Kompressor sitzt vor dem Fader (Fader ändert die Verdichtung nicht), Limiter dahinter (fängt alles für den Export ab)
  - überbrückte Stufen rechnen nicht; alles wirkt live und im Bounce to Disk und wird mit Session und Backup gespeichert

  ![Master-Sektion](docs/master-phone.png)
  ![Master-Ansicht](docs/master-panel-phone.png)
- **AUX-Wege** wie an der Konsole: zwei Sends pro Kanalzug und zwei Return-Kanäle zwischen Kanälen und Master
  - **Send A** (blau) und **Send B** (ocker) als Knöpfe neben dem Pan, 0 dB bei drei Viertel, bis +6 dB; beim Drehen
    steht der Pegel im LCD darunter. Die Taste unter dem Knopf schaltet den Abgriff auf **PRE** Fader (leuchtet)
  - Signalweg: … → FX-Rack → *PRE-Abgriff* → Fader → Mute → Pan → *POST-Abgriff* → Summe. Ein gemuteter Kanal
    (auch durch Solo eines anderen) schickt nichts, die Returns selbst bleiben bei Solo offen
  - **Return A: PLATE · SPRING**, Hall mit rechnerisch erzeugter Impulsantwort (ConvolverNode): Platte, Feder
    (mit den typischen „Drips“) oder Raum, DECAY 0,3–8 s, PRE-DELAY, HIGH CUT, LOW CUT
  - **Return B: TAPE ECHO**, Bandecho mit REPEAT bis über 100 % (schaukelt sich auf, die Bandsättigung hält es im Zaum),
    TONE (jede Wiederholung wird dumpfer), WOW/FLUTTER und **SYNC** auf 1/4, 1/8., 1/8, 1/16 zum Songtempo
  - Jeder Return hat sein eigenes **FX-Rack** (Taste im Return-Kanal): Effekte tauschen oder dahinter weitere stecken,
    z. B. TAPE 24 hinter dem Echo. Hall und Echo gibt es auch als Insert auf Spuren und Summe (dann MIX zurückdrehen)
  - Returns mit Fader, MUTE, VU und Scribble-Strip; sie münden **vor dem Bus-Kompressor** in die Summe
  - ein Return ohne offenen Send (oder gemutet) wird abgezogen und rechnet nicht; zugedrehte Sends ebenso
  - wirkt live und im Bounce to Disk (der Export hängt die Hall-/Echofahne an, höchstens 12 s) und wird mit Session
    und Backup gespeichert

  ![AUX-Sends und Returns](docs/aux-phone.png)
  ![Return-Rack](docs/aux-rack-phone.png)
- **Automation** für Lautstärke, Pan, Mute und die Sends A/B wie in Pro Tools
  - **Track View** im Spurkopf (WAVE, VOL, PAN, MUTE, SND A, SND B): die Spur zeigt statt der Clips die Automationslinie mit
    Breakpoints, die Clips bleiben abgedunkelt dahinter
  - Bearbeiten mit dem Grabber: **antippen** setzt einen Punkt (auf der Linie genau auf der Linie), **ziehen** verschiebt
    ihn (mit Wert-Anzeige, im Grid-Modus auf Taktschläge), auf der Linie ziehen legt einen neuen an, **lang drücken**
    löscht ihn. Im Track-View-Menü: Linie im Loop-Bereich oder ganz löschen
  - **Automationsmodus** je Spur im Spurkopf und im Kanalzug (neben der dB-Anzeige): **OFF**, **READ** (grün),
    **TOUCH**, **LATCH** (gelb/orange), **WRITE** (rot)
  - TOUCH schreibt, solange Fader, Pan oder Send-Knopf angefasst sind, und gleitet danach in 250 ms zur alten Linie zurück;
    LATCH hält den letzten Wert bis Stop; WRITE schreibt ab Play alles und schaltet danach auf TOUCH. Die Mute-Taste
    schaltet beim Schreiben und hält bis Stop. Im Loop entsteht pro Durchlauf eine Fahrt
  - Fader, Pan-Knopf, Send-Knöpfe und Mute-Taste folgen bei der Wiedergabe der Linie, auch die M-Taste im Spurkopf
  - Send-Automation: solange die Linie irgendwo offen ist, bleibt der Weg eingesteckt und der Return rechnet; eine
    ganz zugedrehte Linie schaltet ihn ab. PRE/POST bleibt eine Einstellung des Sends

  ![Send-Automation im Edit-Fenster](docs/send-auto-edit-phone.png)
  - Lautstärke und Sends werden in Regler-Position interpoliert (gerade Linie = gleichmäßige Fahrt), Pan linear, Mute schaltet
    mit 4 ms Blende; geplant wird sample-genau über AudioParam, live genauso wie im Bounce to Disk
  - Mute-Automation wirkt vor Fader und PRE-Sends; Solo ist wie in Pro Tools nicht automatisierbar
  - gespeichert mit Session und Backup, jede Fahrt und jede Punkt-Änderung ist ein Undo-Schritt

  ![Automation im Edit-Fenster](docs/automation-edit-phone.png)
  ![Automationsmodi im Mixer](docs/automation-mix-phone.png)
- **Stereo-Spuren**: „+ Neue Spur“ fragt Mono oder Stereo, das Spurmenü (Spurname im Edit-Fenster, Scribble-Strip
  im Mixer) schaltet um
  - Stereo-Spur: Clips und Aufnahmen behalten beide Kanäle, der Pan-Regler heißt BAL und wirkt als Balance
    (Mitte = beide Seiten unverändert, zur Gegenseite -3 dB bei halb, ganz = aus)
  - Mono-Spur: Stereo-Clips werden zu Mono gemischt, Pan setzt das Signal mit -3-dB-Pan-Law ins Panorama (Mitte je Seite -3 dB, ganz außen 0 dB, wie Pro Tools). Ältere Sessions werden beim Öffnen einmalig um +3 dB auf Fader und Volume-Automation ausgeglichen und klingen in der Mitte gleich laut wie vorher
  - Import: eine Stereo-Datei macht eine leere Mono-Spur zur Stereo-Spur, sonst kommt sie auf eine neue Stereo-Spur darunter
  - Aufnahme stereo, wenn die Spur stereo ist und der Eingang zwei Kanäle liefert (USB-Interface, Stereo-Mikrofon),
    sonst mono auf beide Seiten (Hinweis in der Statuszeile)
  - Kanalzug zeigt ein Doppelzeiger-VU (schwarz links, rot rechts), der Spurkopf zwei LED-Ketten
  - Sessions von vor den Stereo-Spuren: Spuren mit Stereo-Clips werden beim Laden Stereo-Spuren, damit nichts anders klingt
- **Bounce in Place** (Spurmenü → „Bounce in Place…“): rendert eine Spur offline zu einem Clip, mit Clip-Gain, Fades,
  EQ, DYN und FX-Rack, so spart eine fertig bearbeitete Spur auf dem Handy Rechenzeit
  - PRE FADER: Fader, Pan und Automation bleiben live; POST FADER: sie werden eingerechnet (Ergebnis immer stereo)
  - NEUE SPUR legt das Ergebnis unter das Original; GLEICHE SPUR setzt es an dessen Stelle (Name, Sends, Platz bleiben)
    und legt das Original als „… ORIG“ darunter
  - Original wird STUMM oder AUSBLENDEN (inaktiv: kein Kanalzug, rechnet nicht). „n ausgeblendet“ unter den Spuren
    blendet wieder ein
  - Sends und Send-Automation bleiben live, der Ausklang von Hall und Echo im Rack wird angehängt; ein Undo-Schritt

  ![Bounce in Place](docs/stereo-bounce-phone.png)
  ![Stereo-Kanalzug mit Doppelzeiger-VU und BAL](docs/stereo-mix-phone.png)
- **Mix/Edit-Gruppen** (Spurmenü → „Gruppe…“ oder „+ Neue Spur“ → „Gruppe…“): Spuren per Häkchenliste
  zusammenfassen, z. B. „DRUMS“; bis zu 26 Gruppen (a–z), jede Spur in höchstens einer
  - MIX: Fader wandern relativ mit (gleicher Weg, die Abstände bleiben, auch nach dem Anschlag), Mute und Solo gemeinsam,
    auch beim Schreiben von Automation
  - EDIT: Clips im selben Zeitbereich auf den anderen Spuren werden mit markiert und gemeinsam verschoben, getrennt,
    dupliziert und gelöscht. Fades, Crossfades und Fade-Kurven gehen auf den Clips mit, deren Kante an derselben
    Stelle liegt (bis 1 s daneben); Clip-Gain ändert sich auf allen relativ
  - Gruppenbuchstabe im Spurkopf und als Etikett oben auf dem Kanalzug; antippen schaltet die Gruppe vorübergehend
    ab (Spuren wirken einzeln), bearbeitet oder löst sie auf
  - REC bleibt einzeln, weil immer nur eine Spur aufnimmt
- **Ordner** („+ Neue Spur“ → „Ordner…“ bzw. „Routing-Ordner (Bus)…“, Spurmenü → „In Ordner…“)
  - auf- und zuklappbar (▾/▸), zugeklappt sind die Spuren in Edit und Mix verborgen und spielen weiter; die
    Ordnerzeile zeigt, wo darin Clips liegen
  - Solo und Mute am Ordner gelten für alle Spuren darin; Solo auf einer Spur hält ihren Ordner offen
  - ROUTING (BUS): der Ordner bekommt einen eigenen Kanalzug im Mixer (EQ, DYN, FX-Rack, Fader, Pan, Sends,
    Automation), die Spuren laufen dort hinein und dann vor dem Bus-Kompressor auf den Master; z. B. alle Drums
    gemeinsam komprimieren. Live und im Bounce to Disk gleich
  - ein einfacher Ordner kostet keine Rechenzeit; Ordner löschen lässt die Spuren stehen (sie rücken in den
    umgebenden Ordner)
  - Ordner in Ordnern, bis zu drei Ebenen: je Ebene ein Streifen in der Ordnerfarbe am Spurkopf. Mute, Solo und
    Zuklappen wirken über alle Ebenen; eine Spur läuft in den nächsten Routing-Ordner über ihr, ein Routing-Ordner
    im Routing-Ordner in den äußeren
- **Spuren umsortieren**: im Edit-Fenster den geriffelten Farbstreifen links am Spurkopf ziehen, im Mixer lange auf
  den Scribble-Strip drücken und ziehen. Eine orange Linie zeigt, wo die Spur landet; auf der Mitte eines Ordners
  leuchtet er auf und die Spur kommt hinein. Ein Ordner nimmt seinen Inhalt mit, am Rand scrollt die Liste mit.
  Ein Undo-Schritt
- **Spurfarben** (Spurmenü → „Farbe…“): Palette mit 32 Farben; färbt Spurkopf, Clips, das Farbetikett über dem
  Kanalzug und die Kante unter dem Scribble-Strip. Bei Ordnern auf Wunsch samt Inhalt (AUCH INHALT)

  ![Routing-Ordner und Gruppe im Edit-Fenster](docs/groups-edit-phone.png)
  ![Ordner-Kanalzug und Gruppenbuchstaben im Mixer](docs/groups-mix-phone.png)
  ![Spur in einen Ordner ziehen](docs/reorder-edit-phone.png)
  ![Farbwahl](docs/color-picker-phone.png)
- **Aufnahme** (mono oder stereo) über `getUserMedia` + AudioWorklet, ohne Echo-/Rauschunterdrückung
  - Latenzausgleich automatisch geschätzt oder per Loopback-Messung (Session-Menü → „Messen“)
  - optional ein Takt Vorzähler
- **Import** von WAV/MP3/OGG/M4A/FLAC (alles, was der Browser dekodieren kann), auch per Drag & Drop
- **Warp** (wie in Ableton): Samples und Loops passen sich dem Session-Tempo an, ohne dass sich die Tonhöhe ändert
  - Steht das Tempo im Dateinamen („Ghosthack Drum Loop 120 BPM“, „Top_Loop_128_Am“), wird der Loop beim Import
    gleich angepasst (Dateien bis 60 s). Gelbes Schild **W 120** im Clip = gewarpt, Originaltempo 120
  - **WARP**-Taste neben DUP/×N am gewählten Clip: Originaltempo (aus dem Namen, sonst aus der Länge geschätzt:
    1, 2, 4, 8 … Takte), ÷2/×2 und ±1, Modus, **Warp aus**, **Als Session-Tempo** (Session übernimmt das Tempo des Loops)
  - Modus **BEATS** (Drums: schneidet an den Anschlägen, jeder Schlag sitzt exakt im neuen Raster) oder **TONES**
    (Flächen, Bass, Gesang: WSOLA). Bei Namen mit Drum/Beat/Perc/Top/Kick/Hat … ist BEATS voreingestellt
  - Tempo ändern (BPM-Taste oder Session-Menü): gewarpte Clips werden neu gerechnet und bleiben auf ihrem Takt,
    Aufnahmen ohne Warp bleiben, wo sie sind. Ein Undo-Schritt. Gerechnet wird offline in einem Web Worker, das
    Ergebnis liegt wie eine Aufnahme in IndexedDB (das Original bleibt daneben erhalten). Höchstens Faktor 4

  ![Warp-Dialog](docs/warp-dialog-phone.png)
- **Instrument-Spuren und Piano Roll** („+ Neue Spur“ → „Instrument-Spur“): MIDI-Clips mit Noten, gespielt vom
  eingebauten Synth (2 Oszillatoren, Sub, Rauschen, 24-dB-Filter mit Hüllkurve, Mono/Legato mit Glide, 10 Presets)
  oder als **Sampler** mit einem Clip der Session (Grundton, One-Shot/Halten)
  - Clip anlegen: Doppeltipp auf eine leere Stelle der Instrument-Spur (ein Takt) oder Spurmenü; öffnen: gewählten
    MIDI-Clip noch einmal antippen oder **NOTEN** neben DUP/×N. Der Clip zeigt eine Notenvorschau
  - Werkzeuge **STIFT** (tippen setzt, ziehen verschiebt, rechter Rand ändert die Länge, Doppeltipp löscht; neue
    Noten übernehmen Länge und Anschlag der zuletzt angefassten), **PINSEL** (malt Noten), **AUSWAHL** (Rahmen),
    **RADIER**, **SCHERE**. Zwei Finger scrollen und zoomen (waagerecht = Zeit, senkrecht = Tonhöhe), Klaviatur
    und Lineal mit einem Finger ziehen scrollt, Klaviatur antippen spielt den Ton
  - **RASTER** 1/1…1/32, Triolen, frei; **AKKORD**-Stempel (Dur, Moll, 7, maj7, m7, sus, add9 …); **SKALA**
    markiert eine Tonleiter, wahlweise rasten Noten darauf ein; **GHOST** zeigt die Noten der anderen
    Instrument-Spuren blass dahinter; **Velocity-Spur** unten (über viele Noten wischen)
  - **Slide-Noten** (Pfeil): schlagen nicht an, sondern ziehen die klingende Note auf ihren Ton
  - **EDIT**: Quantisieren (voll, 50 %, mit Länge, Swing), Legato, Strum, Arpeggio (↑ ↓ ↑↓ Zufall), Zerhacken,
    Humanisieren, Umkehren, Spiegeln, Transponieren, Duplizieren, Stumm, Clip an Noten anpassen; langes Drücken
    auf eine Note öffnet ihr Menü (Velocity, Slide, Stumm, Löschen)
  - Tastatur: Entf, Strg+A/C/X/V, Strg+B Duplizieren, ↑/↓ Halbton (Umschalt: Oktave), ←/→ Raster, Q Quantisieren,
    1–5 Werkzeuge, Esc schließt
  - Noten liegen in Ticks: Bei einem Tempowechsel bleiben MIDI-Clips auf ihren Takten. Gerechnet wird im Web
    Worker; das Ergebnis spielt wie ein Audio-Clip (auch in der Desktop-App, beim Export und Bounce in Place)
    und wird beim Laden neu gerechnet, nicht gespeichert

  - **MIDI-Keyboard spielen und aufnehmen**: **R** schaltet auch Instrument-Spuren scharf (ohne Mikrofon). Ein
    angeschlossenes Keyboard (USB/Bluetooth, im Browser über Web MIDI, in der Desktop-App nativ) spielt die
    scharfe Instrument-Spur, sonst die ausgewählte; Sustain-Pedal wird beachtet. Die Klaviatur der Piano Roll und
    des Instrument-Fensters spielt mit, solange der Finger liegt (mehrere Finger = Akkord)
  - Aufnehmen mit ● im Transport oder **●** in der Piano Roll (schaltet die Spur dafür scharf): Vorzähler und
    Punch wie bei Audio. Mit **LOOP** (Loop-Bereich) ist es Overdub: jeder Durchlauf landet sofort im Clip und
    klingt im nächsten mit, Undo nimmt Durchlauf für Durchlauf zurück. Gespielte Noten erscheinen schon während
    der Aufnahme rot in der Piano Roll. Liegt an der Stelle schon ein MIDI-Clip, kommen die Noten hinein (der
    Clip wächst auf ganze Takte), sonst entsteht ein neuer
  - Live klingt das Instrument über einen AudioWorklet mit denselben Stimmen wie die gerechneten Clips, im
    Browser durch den Kanalzug der Spur (EQ, FX, Fader)
  - **VST3/CLAP-Instrumente** (Desktop-App): im Instrument-Fenster **PLUGIN** → Instrument wählen (die
    Plugin-Suche findet jetzt auch Instrumente), **EDITOR** öffnet seine Oberfläche. Die native Engine spielt die
    Noten der MIDI-Clips sample-genau und live gespielte Tasten sofort, über ASIO/JACK und durch den Kanalzug
    der Spur; Zustand wird mit der Session gespeichert, Export und Bounce in Place rechnen es mit. Im Browser
    bleibt so eine Spur stumm (Noten und Zustand bleiben erhalten)

  ![Piano Roll](docs/pianoroll-phone.png)
  ![Noten aufnehmen](docs/midirecord-phone.png)
  ![Instrument](docs/instrument-phone.png)
- **Metronom**, Tempo und Taktart
- **Bounce to Disk**: Offline-Mixdown als 16-Bit-Stereo-WAV
- **Speichern**: Session und Audiodaten automatisch in IndexedDB
- **Projektverwaltung** (Session-Menü → „Sessions…“, Strg/Cmd + O): beliebig viele Sessions
  - Session-Browser wie der „Open Session“-Dialog: Name, Änderungsdatum, Spuren, Länge, Größe, sortierbar
  - Neu, Öffnen, Umbenennen, Duplizieren, Speichern unter, Löschen (mit Rückfrage)
  - beim Start öffnet sich die zuletzt offene Session
  - Duplikate teilen sich die Aufnahmen; gelöscht wird nur Audio, das keine Session mehr benutzt
  - „Backup laden“ legt eine neue Session an, die offene bleibt erhalten

## Tastenkürzel

| Taste | Funktion |
| --- | --- |
| Leertaste | Play/Stop |
| R | Aufnahme |
| Strg/Cmd + = | Edit/Mix umschalten |
| Strg/Cmd + O | Session-Browser |
| Strg/Cmd + E | Clip am Cursor trennen |
| Strg/Cmd + D | Gewählten Clip duplizieren |
| Alt + R | Gewählten Clip mehrfach wiederholen |
| Alt + I | Mithören an/aus (scharfe Spur durch ihren Kanalzug) |
| Strg/Cmd + Z | Rückgängig |
| Strg/Cmd + Umschalt + Z (oder Strg + Y) | Wiederholen |
| Entf / Backspace | Gewählten Clip löschen |
| Enter / Pos1 | Zum Anfang |
| L | Loop Playback an/aus |
| M | Marker an der aktuellen Position |
| , / . | Zum vorigen / nächsten Marker oder Abschnitt |

## Aufbau

```
src/
  model.ts            Datenmodell (Session, Spuren, Ordner, Clips)
  groups.ts           Mix/Edit-Gruppen: Verlinkung, relative Fader
  monitor.ts          Mute/Solo samt Ordnern (was hörbar ist)
  monitoring.ts       Mithören über den Kanalzug (Aus/Auto/Immer, Auto Input wie Pro Tools)
  order.ts            Spuren umsortieren (Ziehen, in/aus Ordnern, Ordner in Ordnern)
  timeline.ts         Loop-Bereich, Wiedergabe-Segmente, Marker und Abschnitte
  automation.ts       Automation: Linien, Modi, Schreibfahrten, Planung als AudioParam-Ereignisse
  fader.ts            Fader-Kennlinie (Position ↔ dB)
  fades.ts            Fade-Kurven, Crossfades, Clip-Gain (Hüllkurven für Wiedergabe, Export und Anzeige)
  warp.ts             Warp: Originaltempo aus Dateiname/Länge, Clip-Zeiten beim Tempowechsel umrechnen
  midi/notes.ts       Noten in Ticks und die Piano-Roll-Werkzeuge (Quantisieren, Strum, Arpeggio, Akkorde, Skalen)
  midi/instrument.ts  Instrument einer Spur: Synth-Parameter, Presets, Sampler
  midi/synth.ts       Klangerzeugung (Stimmen, Slide/Legato, Synth und Sampler), reines TS
  midi/renderer.ts    rechnet MIDI-Clips im Worker (render-worker.ts) zu Puffern für die Engine, Vorhören
  midi/live.ts        Live-Spielen über den AudioWorklet synth-worklet.ts; midi/input.ts MIDI-Eingang
  midi/record.ts      Notenaufnahme (Loop, Punch) und Ablage in MIDI-Clips
  ui/pianoroll.ts     Piano Roll; ui/instrument.ts Instrument-Fenster
  app.ts              Zustand und alle Aktionen
  audio/engine.ts     Kanalzüge, Wiedergabe, Metronom, Aufnahme, Latenzmessung
  audio/clipgain.ts   Fade- und Gain-Stufe pro Clip (geplante Kurven)
  audio/stretch.ts    Time-Stretch ohne Tonhöhenänderung: BEATS (Anschläge) und TONES (WSOLA), Worker stretch-worker.ts
  audio/export.ts     Offline-Mixdown, Bounce in Place (renderTrack) und WAV-Encoder
  audio/panner.ts     Kanaleingang mono/stereo, Pan (mono) bzw. Balance (stereo)
  bounce.ts           Bounce in Place: wie die Spur nach dem Rendern aussieht
  audio/eqchain.ts    Kanal-EQ als Biquad-Kette (live und offline)
  audio/compchain.ts  Kanal-Kompressor und Verdrahtung PRE/POST EQ (live und offline)
  audio/fxrack.ts     FX-Rack: Module verketten, Bypass ohne Rechenzeit (live und offline)
  audio/automation.ts Automation auf AudioParams planen (live und offline)
  audio/auxbus.ts     AUX-Wege: Send-Abgriffe PRE/POST und Return-Kanäle (live und offline)
  audio/masterchain.ts Master-Sektion als Web-Audio-Kette, Inserts mit Bypass, Stereo-Matrix
  audio/masterdsp.ts  Bus-Kompressor und Limiter (Sample für Sample, testbar)
  audio/fxdsp.ts      OPTO, FET, DE-ESSER, GATE (Sample für Sample, testbar)
  audio/tunedsp.ts    PITCH TUNE: Tonhöhenerkennung (YIN), Skalen, Verschiebung (testbar)
  audio/denoisedsp.ts DENOISER: STFT-Rauschunterdrückung, LEARN, AUTO-Schätzung (testbar)
  audio/dspstate.ts   Merkt sich, wo der DSP-Worklet geladen ist; FX-Module warten darauf
  audio/dsp-worklet.ts   AudioWorklet um masterdsp.ts und fxdsp.ts (Vite bündelt ihn als eigenes Skript)
  auxsend.ts          AUX-Sends und Returns: Datenmodell, Knopfweg, wann ein Return rechnet, Ausklang
  master.ts           Master-Sektion: Datenmodell, Regelbereiche, Kennlinie, Breiten-Matrix
  comp.ts             Kompressor-Regelbereiche, Kennlinie, GR-Stufen
  fx/registry.ts      Liste aller Effekte, Rack-Logik (Einsetzen, Verschieben, Laden)
  fx/types.ts         Schnittstelle eines Effekts (FxDef)
  fx/tape.ts          TAPE 24
  fx/tube.ts          TUBE DRIVE
  fx/progeq.ts        PROGRAM EQ
  fx/reverb.ts        PLATE · SPRING (Hall)
  fx/reverbir.ts      Impulsantworten für Platte, Feder und Raum (rechnerisch erzeugt)
  fx/echo.ts          TAPE ECHO
  fx/opto.ts          OPTO LEVELER
  fx/fet.ts           FET LIMITER
  fx/deesser.ts       DE-ESSER
  fx/gate.ts          NOISE GATE
  fx/chorus.ts        CHORUS ENSEMBLE
  fx/tune.ts          PITCH TUNE
  fx/denoise.ts       DENOISER (Rauschbild in versteckten Reglern n0 … n47)
  fx/learn.ts         LEARN des DENOISER beenden (Taste oder Stop), Rauschbild abholen und speichern
  fx/workletfx.ts     Audio-Kette für Effekte, die im DSP-Worklet rechnen (mit GR-Rückmeldung)
  fx/shaper.ts        Sättigungskennlinien
  eq.ts               EQ-Modelle, Regelbereiche, Frequenzgang-Berechnung
  storage/db.ts       IndexedDB (mehrere Sessions, Audio-Aufräumen)
  sessions.ts         Projektverwaltung: Übersicht, Namen, Sortierung
  ui/controls.ts      Fader, Drehregler, VU-Meter, LED-Kette
  ui/edit.ts          Edit-Fenster mit Touch-Gesten
  ui/mix.ts           Mix-Fenster (Konsole)
  ui/eq.ts            EQ-Modul im Kanalzug und große EQ-Ansicht
  ui/comp.ts          DYN-Modul mit GR-LEDs und große Dynamics-Ansicht
  ui/master.ts        Master-Stufen im Kanalzug, GR-Zeiger, Peak/RMS-Meter, Master-Ansicht
  ui/fx.ts            FX-Taste im Kanalzug und Rack-Fenster (Frontplatten aus der Parameterliste)
  ui/transport.ts     Obere Leiste mit Transport und Zähler
  ui/session.ts       Session-Menü
  ui/sessions.ts      Session-Browser (Projektverwaltung)
  ui/locations.ts     Memory Locations (Marker- und Abschnittsliste)
  ui/confirm.ts       Bestätigungsdialog (Spur löschen)
  ui/automation.ts    Automationslinie zeichnen, Menüs für Track View und Automationsmodus
  ui/menu.ts          Aufklappmenü
  ui/trackmenu.ts     Spurmenü (Mono/Stereo, Gruppe, Ordner, Bounce in Place, Ausblenden), Bounce-Dialog
  ui/groups.ts        Dialoge für Gruppen und Ordner (Häkchenliste), Menü am Gruppenbuchstaben
  ui/reorder.ts       Ziehen zum Umsortieren (Edit: Griff am Spurkopf, Mixer: Scribble-Strip lang drücken)
  ui/color.ts         Farbwahl für Spuren und Ordner
scripts/
  bench-tracks.mjs    Performance-Messung mit 8–32 Spuren
  bench-fx.mjs        CPU je FX-Modul
public/
  recorder-worklet.js AudioWorklet für die Aufnahme
  sw.js               Service Worker (Offline-Cache)
```

## Neuen Effekt einbauen

1. Datei `src/fx/<name>.ts` mit einer `FxDef` anlegen (Vorlage: `src/fx/tube.ts`): Typ-Schlüssel, Name und Farben
   der Frontplatte, Reglerliste (`params`) und `create(ctx)`, das die Web-Audio-Kette baut und `apply()` anbietet.
2. In `FX_REGISTRY` (`src/fx/registry.ts`) eintragen; `category` bestimmt die Spalte in der Auswahl.

Frontplatte, Auswahlliste, Bypass, Speichern, Backup und Export kommen damit automatisch. Den Typ-Schlüssel nie
umbenennen, sonst fallen gespeicherte Module beim Laden weg.

Optional: `meter` ('vu', 'leds', 'gate') setzt ein GR-Meter auf die Frontplatte, gespeist aus
`FxProcessor.reduction`. `skin` gibt der Platte die CSS-Klasse `fx-skin-<skin>`; jeder Regler steckt in
`.fx-p-<id>`, das Meter in `.fx-meter`, so lässt sich die Anordnung per `grid-template-areas` frei gestalten
(Beispiele in `styles.css` unter „Dynamik- und Modulations-Module“). Dynamik mit Sample-genauer Regelung gehört
in den Worklet: DSP-Klasse in `audio/fxdsp.ts`, in `audio/dsp-worklet.ts` registrieren, `create` gibt
`new WorkletFx(ctx, '<name>')` zurück.

## CPU je FX-Modul

Gemessen mit `node scripts/bench-fx.mjs` (Dev-Server muss laufen): ein Modul in Grundstellung, 20 s Stereo, Anteil
eines Desktop-Kerns (Chromium 158, Median aus 5 Läufen, leeres Rack abgezogen). Auf dem Handy grob mal 3 bis 5.

| Modul | CPU |
|---|---:|
| OPTO LEVELER | 0,3 % |
| FET LIMITER (auch ALL, MIX 50 %) | 0,3 % |
| DE-ESSER | 0,3 % |
| NOISE GATE | 0,2 % |
| CHORUS ENSEMBLE (I bis ENS) | 0,8–0,9 % |
| TAPE 24 / TUBE DRIVE | 0,8 % |
| PROGRAM EQ | 0,3 % |
| PITCH TUNE | 1,1 % |
| DENOISER | 1,8 % |
| TAPE ECHO | 0,4 % |
| PLATE · SPRING | 2,7–2,9 % |

Live kommt beim Worklet je Modul noch die Rückmeldung fürs Meter dazu (30 Nachrichten pro Sekunde), das ist
vernachlässigbar. Überbrückte Module rechnen nicht.

## Performance bei vielen Spuren

Gemessen mit `node scripts/bench-tracks.mjs` (Dev-Server muss laufen). Jede Spur spielt einen Clip ab.
„Audio“ ist die Rechenzeit der Kanalzüge im Verhältnis zur Echtzeit auf **einem** Desktop-Kern (Offline-Rendering
mit denselben EQ-/Kompressor-Ketten wie live). „EQ+Comp“ = Hochpass, alle vier Bänder verstellt, Kompressor an.
Die Bildrate wurde mit 6x gedrosselter CPU gemessen.

| Spuren | Audio, EQ flach + Comp aus | Audio, EQ+Comp | Mixer fps (6x gedrosselt) | Edit fps (6x gedrosselt) |
|---:|---:|---:|---:|---:|
| 8  | 1,4 % | 5 %  | 58 | 60 |
| 16 | 2,8 % | 11 % | 59 | 59 |
| 24 | 4,6 % | 18 % | 42–49 | 50–56 |
| 32 | 7,2 % | 25–28 % | 48–51 | 37–50 |

Ein schwächeres Android-Handy rechnet grob 3- bis 5-mal langsamer als ein Desktop-Kern, und der Audiothread sollte
unter etwa 60 % bleiben. Daraus folgt: **16 Spuren mit vollem EQ und Kompressor** gehen auch auf schwachen Geräten,
**24** wird dort eng, **32** voll bearbeitete Spuren eher nur auf guten Handys. Spuren mit flachem EQ und
ausgeschaltetem Kompressor kosten fast nichts: Bänder auf 0 dB, ein ausgeschalteter Hochpass und ein ausgeschalteter
Kompressor werden aus der Kette genommen und rechnen nicht mit. Meter werden nur für sichtbare Kanäle gezeichnet.

FX-Module rechnen mit 4-fachem Oversampling (gegen Aliasing bei der Sättigung) und sind darum teurer: 16 Spuren mit
je einem eingeschalteten TAPE 24 kamen auf 14 % eines Desktop-Kerns, dieselben 16 Spuren mit überbrücktem TAPE auf
4 % (ohne Rack gleich viel). Ein Sättigungsmodul kostet also grob so viel wie ein voll eingestellter Kanalzug.

Die Master-Sektion fällt kaum ins Gewicht (Offline-Render, Anteil eines Desktop-Kerns): alles aus 0,3 %, Bus-Kompressor
0,6 %, Limiter 0,5 %, alle Stufen inklusive PROGRAM EQ 1,1 %.

AUX-Wege (8 Spuren, Offline-Render, Anteil eines Desktop-Kerns): Sends zu 4,3 %, alle Spuren auf das Bandecho
3,9 % (kostet praktisch nichts), alle auf den Hall mit 2,2 s rund 9 %, mit 8 s rund 17 %. Der Hall ist also das teuerste
Modul: Seine Kosten wachsen mit DECAY, hängen aber nicht davon ab, wie viele Kanäle hineinschicken. Live verteilt
Chrome die lange Hallfahne auf einen Hintergrund-Thread. Wird es auf dem Handy eng, zuerst DECAY kürzen.

## Bekannte Grenzen

- Fade-Änderungen während der Wiedergabe sind erst ab dem nächsten Start hörbar (Clip-Gain sofort)
- Aufnahme immer auf eine scharfgeschaltete Spur; stereo nur, wenn Browser und Gerät zwei Eingangskanäle liefern
- Stereo-Clips zeigen eine gemeinsame Wellenform (nicht L/R getrennt)
- Ordner gehen höchstens drei Ebenen tief
- Instrument-Spuren: kein MIDI-Import/Export; der Ausklang einer Note des eingebauten Synths endet am Clip-Ende.
  In der Desktop-App klingt der eingebaute Synth/Sampler beim Live-Spielen trocken über die Standard-Ausgabe des
  Systems (nicht über ASIO/JACK); VST3/CLAP-Instrumente spielen live über die Engine
- Web MIDI gibt es in Chrome und Edge (fragt einmal nach); Safari kann es nicht, Firefox nur eingeschränkt. Ohne
  MIDI spielt die Klaviatur der Piano Roll
- Im Mixer haben einfache Ordner keinen Kanalzug: Wer einen Kanalzug vor den ersten Kanal eines Ordners zieht,
  legt ihn in diesen Ordner (wie im Edit-Fenster); die Statuszeile sagt, wo er gelandet ist
- Android-Latenz hängt stark vom Gerät ab; für tightes Overdubbing einmal „Messen“ ausführen
