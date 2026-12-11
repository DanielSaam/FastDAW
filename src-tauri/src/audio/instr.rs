//! Instrument-Plugin einer Spur (VST3/CLAP): spielt die Noten der MIDI-Clips im Takt der
//! Wiedergabe und live gespielte Tasten (MIDI-Keyboard, Klaviatur) sofort.
//!
//! Die Oberfläche schickt die Noten fertig auf der Zeitleiste (Sekunden, Clip-Fenster schon
//! angewandt); hier werden sie zu Ereignissen in Samples. Springt die Wiedergabe (Loop, Stop,
//! Locate), gehen alle klingenden Noten der Clips aus, damit nichts hängen bleibt.

use std::sync::Arc;

use serde::Deserialize;

use crate::plugins::{NoteEvent, Plugin};

/// Note aus einem MIDI-Clip (Zeitleiste in Sekunden)
#[derive(Deserialize, Debug, Clone, Copy)]
pub struct NoteSpec {
    /// Beginn
    pub t: f64,
    /// Länge
    pub d: f64,
    pub p: u8,
    /// Anschlag 1..127
    pub v: u8,
}

/// Live gespielte Tasten, die auf den nächsten Block warten
const LIVE_MAX: usize = 128;
/// Ereignisse je Block (Rest folgt im nächsten)
const BLOCK_MAX: usize = 512;

#[derive(Clone, Copy)]
struct Ev {
    at: i64,
    pitch: u8,
    /// 0 = Note-Off
    vel: u8,
}

/// Ereignis-Planung ohne Plugin (testbar): Clip-Noten im Takt, Sprünge, Live-Tasten
pub struct NoteSeq {
    /// Zeitleiste: nach Zeit sortiert, bei gleicher Zeit Offs vor Ons
    events: Vec<Ev>,
    next: usize,
    /// Wo der nächste Block beginnen müsste (sonst wurde gesprungen)
    expect: Option<i64>,
    /// Klingende Noten aus den Clips (Zähler je Taste)
    sounding: [u8; 128],
    live: Vec<(u8, u8)>,
    block: Vec<NoteEvent>,
}

impl NoteSeq {
    pub fn new(notes: &[NoteSpec], sr: f64) -> Self {
        let mut events = Vec::with_capacity(notes.len() * 2);
        for n in notes {
            let on = (n.t * sr).round() as i64;
            let off = ((n.t + n.d) * sr).round() as i64;
            if off <= on || n.p > 127 {
                continue;
            }
            events.push(Ev {
                at: on,
                pitch: n.p,
                vel: n.v.clamp(1, 127),
            });
            events.push(Ev { at: off, pitch: n.p, vel: 0 });
        }
        events.sort_by_key(|e| (e.at, e.vel != 0));
        Self {
            events,
            next: 0,
            expect: None,
            sounding: [0; 128],
            live: Vec::with_capacity(LIVE_MAX),
            block: Vec::with_capacity(BLOCK_MAX),
        }
    }

    /// Taste live gespielt (vel 0 = loslassen); kommt im nächsten Block an
    pub fn live(&mut self, pitch: u8, vel: u8) {
        if self.live.len() < LIVE_MAX && pitch < 128 {
            self.live.push((pitch, vel));
        }
    }

    /// Zustand vom alten Mix übernehmen (neu gebaut, z. B. Noten geändert)
    pub fn inherit(&mut self, old: &NoteSeq) {
        self.sounding = old.sounding;
        self.expect = old.expect;
        // Ohne Speicheranforderung (läuft im Audio-Thread)
        let room = LIVE_MAX - self.live.len();
        self.live.extend_from_slice(&old.live[..old.live.len().min(room)]);
        if let Some(e) = self.expect {
            self.next = self.events.partition_point(|x| x.at < e);
        }
    }

    fn all_off(&mut self) {
        for p in 0..128u8 {
            if self.sounding[p as usize] > 0 && self.block.len() < BLOCK_MAX {
                self.block.push(NoteEvent {
                    offset: 0,
                    pitch: p,
                    vel: 0.0,
                    on: false,
                });
            }
        }
        self.sounding = [0; 128];
    }

    /// Ereignisse eines Blocks (pos = Zeitleiste; Clip-Noten nur beim Abspielen)
    pub fn collect(&mut self, pos: i64, n: usize, playing: bool) -> &[NoteEvent] {
        self.block.clear();
        if !playing {
            if self.expect.take().is_some() {
                self.all_off();
            }
        } else {
            if self.expect != Some(pos) {
                // Gesprungen (Start, Loop, Locate): Clip-Noten aus, ab hier weiter
                self.all_off();
                self.next = self.events.partition_point(|e| e.at < pos);
            }
            let end = pos + n as i64;
            while self.next < self.events.len() && self.events[self.next].at < end && self.block.len() < BLOCK_MAX {
                let e = self.events[self.next];
                self.next += 1;
                let s = &mut self.sounding[e.pitch as usize];
                if e.vel == 0 {
                    if *s == 0 {
                        continue;
                    }
                    *s -= 1;
                } else {
                    *s = s.saturating_add(1);
                }
                self.block.push(NoteEvent {
                    offset: (e.at - pos).max(0) as u32,
                    pitch: e.pitch,
                    vel: e.vel as f32 / 127.0,
                    on: e.vel != 0,
                });
            }
            self.expect = Some(end);
        }
        let room = BLOCK_MAX - self.block.len();
        let take = self.live.len().min(room);
        for (p, v) in self.live.drain(..take) {
            self.block.push(NoteEvent {
                offset: 0,
                pitch: p,
                vel: v as f32 / 127.0,
                on: v != 0,
            });
        }
        // Stabil nach Zeit (Live-Tasten liegen auf 0)
        self.block.sort_by_key(|e| e.offset);
        &self.block
    }
}

pub struct Instrument {
    pub plug: Arc<Plugin>,
    pub seq: NoteSeq,
}

impl Instrument {
    pub fn new(plug: Arc<Plugin>, notes: &[NoteSpec], sr: f64) -> Self {
        Self {
            plug,
            seq: NoteSeq::new(notes, sr),
        }
    }

    /// Block rechnen: l/r bekommen den Klang des Instruments (Eingang ist Stille)
    pub fn render(&mut self, pos: i64, n: usize, playing: bool, l: &mut [f32], r: &mut [f32]) {
        let block = self.seq.collect(pos, n, playing);
        l[..n].fill(0.0);
        r[..n].fill(0.0);
        if !self.plug.process_notes(l, r, n, block) {
            l[..n].fill(0.0);
            r[..n].fill(0.0);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn short(v: &[NoteEvent]) -> Vec<(u32, u8, bool)> {
        v.iter().map(|e| (e.offset, e.pitch, e.on)).collect()
    }

    fn note(t: f64, d: f64, p: u8) -> NoteSpec {
        NoteSpec { t, d, p, v: 100 }
    }

    // sr = 100: eine Sekunde = 100 Samples, Blöcke zu 10
    #[test]
    fn plays_notes_in_blocks() {
        let mut s = NoteSeq::new(&[note(0.05, 0.1, 60), note(0.12, 0.03, 64)], 100.0);
        assert_eq!(short(s.collect(0, 10, true)), vec![(5, 60, true)]);
        assert_eq!(short(s.collect(10, 10, true)), vec![(2, 64, true), (5, 60, false), (5, 64, false)]);
        assert!(s.collect(20, 10, true).is_empty());
    }

    #[test]
    fn jump_and_stop_release_sounding_notes() {
        let mut s = NoteSeq::new(&[note(0.0, 1.0, 60), note(0.5, 0.2, 62)], 100.0);
        assert_eq!(short(s.collect(0, 10, true)), vec![(0, 60, true)]);
        // Loop zurück auf 0: Note aus, dann wieder an
        let b = short(s.collect(0, 10, true));
        assert_eq!(b, vec![(0, 60, false), (0, 60, true)]);
        // Locate mitten in die zweite Note: 60 aus, 62 setzt erst beim nächsten Anschlag ein
        assert_eq!(short(s.collect(55, 10, true)), vec![(0, 60, false)]);
        // Stop: nichts klingt mehr aus den Clips
        assert!(s.collect(65, 10, false).is_empty());
        s.collect(40, 10, true);
        assert_eq!(short(s.collect(50, 10, true)), vec![(0, 62, true)]);
        assert_eq!(short(s.collect(60, 10, false)), vec![(0, 62, false)]);
    }

    #[test]
    fn live_keys_join_the_next_block() {
        let mut s = NoteSeq::new(&[], 100.0);
        s.live(60, 90);
        s.live(60, 0);
        assert_eq!(short(s.collect(0, 10, false)), vec![(0, 60, true), (0, 60, false)]);
        assert!(s.collect(0, 10, false).is_empty());
    }

    #[test]
    fn inherit_keeps_position_and_sounding_notes() {
        let mut a = NoteSeq::new(&[note(0.0, 0.5, 60)], 100.0);
        a.collect(0, 10, true);
        let mut b = NoteSeq::new(&[note(0.0, 0.5, 60), note(0.3, 0.1, 64)], 100.0);
        b.inherit(&a);
        // Kein Sprung: läuft bei 10 weiter, alte Note endet regulär
        assert!(b.collect(10, 10, true).is_empty());
        assert_eq!(short(b.collect(20, 20, true)), vec![(10, 64, true)]);
        assert_eq!(short(b.collect(40, 20, true)), vec![(0, 64, false), (10, 60, false)]);
    }
}
