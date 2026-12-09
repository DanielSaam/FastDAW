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
```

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

## Funktionen (MVP)

- **Edit-Fenster**: bis zu 8 Spuren, Clips mit Wellenform, Lineal in Takten, Edit-Cursor und Playhead
  - Grabber (Clips verschieben, auch zwischen Spuren) und Selector (Cursor setzen)
  - Slip/Grid (Einrasten auf Taktschläge), Clip am Cursor trennen, Clip löschen
  - Ein Finger scrollt, zwei Finger zoomen (Pinch), Strg+Mausrad zoomt am Desktop
- **Timeline** im Stil von Pro Tools: Marker-Lineal über dem Takt-Lineal, links daneben die Tasten
  **+** (Marker), **☰** (Memory Locations), **LOOP** und **PUNCH**
  - **Loop-Bereich**: in der Taktzeile aufziehen (oder mit dem Selector über die Spuren), Enden mit dem Finger ziehen.
    Blau = Auswahl, grün = Loop Playback, rot = Punch. Play zeigt bei aktivem Loop den Loop-Pfeil
  - **Loop Playback** wiederholt den Bereich nahtlos (jeder Durchlauf wird sample-genau geplant), Metronom läuft mit
  - **Punch-In**: Aufnahme nur im Loop-Bereich, mit einem Takt Vorlauf, stoppt am Bereichsende von selbst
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
- **Aufnahme** (mono) über `getUserMedia` + AudioWorklet, ohne Echo-/Rauschunterdrückung
  - Latenzausgleich automatisch geschätzt oder per Loopback-Messung (Session-Menü → „Messen“)
  - optional ein Takt Vorzähler
- **Import** von WAV/MP3/OGG/M4A/FLAC (alles, was der Browser dekodieren kann), auch per Drag & Drop
- **Metronom**, Tempo und Taktart
- **Bounce to Disk**: Offline-Mixdown als 16-Bit-Stereo-WAV
- **Speichern**: Session und Audiodaten automatisch in IndexedDB

## Tastenkürzel

| Taste | Funktion |
| --- | --- |
| Leertaste | Play/Stop |
| R | Aufnahme |
| Strg/Cmd + = | Edit/Mix umschalten |
| Strg/Cmd + E | Clip am Cursor trennen |
| Entf / Backspace | Gewählten Clip löschen |
| Enter / Pos1 | Zum Anfang |
| L | Loop Playback an/aus |
| M | Marker an der aktuellen Position |
| , / . | Zum vorigen / nächsten Marker oder Abschnitt |

## Aufbau

```
src/
  model.ts            Datenmodell (Session, Spuren, Clips)
  timeline.ts         Loop-Bereich, Wiedergabe-Segmente, Marker und Abschnitte
  app.ts              Zustand und alle Aktionen
  audio/engine.ts     Kanalzüge, Wiedergabe, Metronom, Aufnahme, Latenzmessung
  audio/export.ts     Offline-Mixdown und WAV-Encoder
  audio/eqchain.ts    Kanal-EQ als Biquad-Kette (live und offline)
  audio/compchain.ts  Kanal-Kompressor und Verdrahtung PRE/POST EQ (live und offline)
  comp.ts             Kompressor-Regelbereiche, Kennlinie, GR-Stufen
  eq.ts               EQ-Modelle, Regelbereiche, Frequenzgang-Berechnung
  storage/db.ts       IndexedDB
  ui/controls.ts      Fader, Drehregler, VU-Meter, LED-Kette
  ui/edit.ts          Edit-Fenster mit Touch-Gesten
  ui/mix.ts           Mix-Fenster (Konsole)
  ui/eq.ts            EQ-Modul im Kanalzug und große EQ-Ansicht
  ui/comp.ts          DYN-Modul mit GR-LEDs und große Dynamics-Ansicht
  ui/transport.ts     Obere Leiste mit Transport und Zähler
  ui/session.ts       Session-Menü
  ui/locations.ts     Memory Locations (Marker- und Abschnittsliste)
public/
  recorder-worklet.js AudioWorklet für die Aufnahme
  sw.js               Service Worker (Offline-Cache)
```

## Bekannte Grenzen

- Kein Undo, keine Fades, keine Plugins/Inserts (die IN/OUT-Felder am Kanalzug sind derzeit Dekoration)
- Aufnahme nur mono und immer auf eine scharfgeschaltete Spur
- Android-Latenz hängt stark vom Gerät ab; für tightes Overdubbing einmal „Messen“ ausführen
