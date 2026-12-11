// MIDI-Eingang: Keyboards und Controller. Im Browser über Web MIDI, in der Desktop-App über die
// native Seite (midir), weil WebKitGTK kein Web MIDI kennt und WebView2 je nach Version nachfragt.
// Liefert Note-On/Off (Anschlag 0 = Off), Sustain-Pedal (CC 64) hält das Loslassen zurück.

import { Channel, invoke, isTauri } from '@tauri-apps/api/core';

export interface MidiHandlers {
  noteOn(p: number, v: number, at: number): void;
  noteOff(p: number, at: number): void;
  /** Geräteliste hat sich geändert */
  devices?(names: string[]): void;
}

/** Zeitstempel in performance.now()-Millisekunden */
export type MidiStamp = number;

export class MidiInput {
  private names: string[] = [];
  private sustain = false;
  /** Während Sustain losgelassene Tasten */
  private sustained = new Set<number>();
  /** Gedrückte Tasten (gegen doppelte Offs nach Sustain) */
  private down = new Set<number>();
  private started = false;
  private stopNative: (() => void) | null = null;
  state: 'off' | 'ready' | 'denied' | 'unsupported' = 'off';

  constructor(private h: MidiHandlers) {}

  get devices(): string[] {
    return this.names;
  }

  get supported(): boolean {
    return isTauri() || (typeof navigator !== 'undefined' && 'requestMIDIAccess' in navigator);
  }

  /** Eingänge öffnen (einmal; danach folgt die Liste dem Ein-/Ausstecken) */
  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    if (isTauri()) return this.startNative();
    if (!('requestMIDIAccess' in navigator)) {
      this.state = 'unsupported';
      return;
    }
    try {
      const access = await navigator.requestMIDIAccess({ sysex: false });
      const bind = (): void => {
        const names: string[] = [];
        access.inputs.forEach((inp) => {
          inp.onmidimessage = (e) => e.data && this.message(e.data, e.timeStamp);
          if (inp.state === 'connected') names.push(inp.name || 'MIDI-Eingang');
        });
        this.setDevices(names);
      };
      access.onstatechange = bind;
      bind();
      this.state = 'ready';
    } catch (e) {
      console.warn('Web MIDI', e);
      this.state = 'denied';
      this.started = false;
    }
  }

  private async startNative(): Promise<void> {
    const ch = new Channel<number[] | ArrayBuffer>();
    ch.onmessage = (m) => this.message(m instanceof ArrayBuffer ? new Uint8Array(m) : Uint8Array.from(m), performance.now());
    const open = async (): Promise<string[]> => invoke<string[]>('midi_open', { channel: ch });
    try {
      this.setDevices(await open());
      this.state = 'ready';
    } catch (e) {
      console.warn('MIDI (nativ)', e);
      this.state = 'unsupported';
      this.started = false;
      return;
    }
    // Ein-/Ausstecken: alle 2 s die Portliste vergleichen und bei Änderung neu verbinden
    const timer = window.setInterval(() => {
      void invoke<string[]>('midi_ports').then(async (names) => {
        if (names.join('\n') !== this.names.join('\n')) this.setDevices(await open());
      });
    }, 2000);
    this.stopNative = () => clearInterval(timer);
  }

  private setDevices(names: string[]): void {
    if (names.join('\n') === this.names.join('\n')) return;
    this.names = names;
    this.h.devices?.(names);
  }

  /** Eine MIDI-Nachricht auswerten (alle Kanäle) */
  message(d: Uint8Array, at: MidiStamp): void {
    const kind = d[0] & 0xf0;
    if (kind === 0x90 && d[2] > 0) {
      const p = d[1];
      this.sustained.delete(p);
      if (this.down.has(p)) this.h.noteOff(p, at);
      this.down.add(p);
      this.h.noteOn(p, d[2], at);
    } else if (kind === 0x80 || (kind === 0x90 && d[2] === 0)) {
      const p = d[1];
      if (!this.down.has(p)) return;
      if (this.sustain) this.sustained.add(p);
      else {
        this.down.delete(p);
        this.h.noteOff(p, at);
      }
    } else if (kind === 0xb0 && d[1] === 64) {
      const on = d[2] >= 64;
      if (on === this.sustain) return;
      this.sustain = on;
      if (!on) {
        for (const p of this.sustained) {
          this.down.delete(p);
          this.h.noteOff(p, at);
        }
        this.sustained.clear();
      }
    } else if (kind === 0xb0 && (d[1] === 123 || d[1] === 120)) {
      // All Notes Off / All Sound Off
      this.releaseAll(at);
    }
  }

  /** Alles los (Spurwechsel, Stop) */
  releaseAll(at: MidiStamp = performance.now()): void {
    for (const p of this.down) this.h.noteOff(p, at);
    this.down.clear();
    this.sustained.clear();
    this.sustain = false;
  }

  dispose(): void {
    this.stopNative?.();
  }
}
