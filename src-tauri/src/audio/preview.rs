// Vorhören aus dem Dateibrowser über die native Engine (ASIO, JACK …): Die Desktop-App hat sonst
// nur die Standardausgabe des WebViews, und die ist bei ASIO meist ein anderes Gerät oder stumm.
//
// Ein Klang zur Zeit, am Master vorbei wie das Metronom. Mit `sync` setzt er bei laufendem
// Playback auf dem nächsten Schlag ein; ein Loop steht dabei an der Stelle, an der er stünde,
// wenn er seit Takt 1 liefe (wie syncStart in src/browser/syncpreview.ts).

use std::sync::Arc;

use super::mix::AudioBuf;

pub struct PreviewVoice {
    buf: Arc<AudioBuf>,
    gain: f32,
    /// Loop-Länge in Samples (Puffer schon aufs Session-Tempo gedehnt), 0 = One-Shot
    loop_len: usize,
    sync: bool,
    /// Samples je Schlag (Session-Tempo)
    beat: f64,
    /// Stillstand: nächstes Sample im Puffer
    idx: usize,
    /// Im Takt: Song-Position (hörbar), an der der Klang einsetzt
    start: Option<i64>,
    done: bool,
}

impl PreviewVoice {
    pub fn new(buf: Arc<AudioBuf>, gain: f32, loop_len: usize, sync: bool, from: usize, bpm: f64, sr: f64) -> Self {
        let beat = if bpm > 0.0 { sr * 60.0 / bpm } else { sr / 2.0 };
        Self {
            idx: from.min(buf.frames),
            buf,
            gain,
            loop_len,
            sync,
            beat,
            start: None,
            done: false,
        }
    }

    pub fn set_gain(&mut self, g: f32) {
        self.gain = g;
    }

    pub fn finished(&self) -> bool {
        self.done
    }

    fn sample(&self, i: usize) -> (f32, f32) {
        let ch = &self.buf.channels;
        let l = ch.first().map_or(0.0, |c| c[i]);
        let r = ch.get(1).map_or(l, |c| c[i]);
        (l, r)
    }

    /// `song`: hörbare Song-Position des ersten Samples dieses Blocks, None = Playback steht
    pub fn render(&mut self, song: Option<i64>, l: &mut [f32], r: &mut [f32]) {
        let frames = self.buf.frames;
        if self.done || frames == 0 {
            self.done = true;
            return;
        }
        let g = self.gain;
        let n = l.len();
        match (self.sync, song) {
            (true, Some(pos)) => {
                // Einsatz auf dem nächsten Schlag; nach einem Sprung zurück (Loop-Bereich) neu suchen
                let start = match self.start {
                    Some(s) if pos >= s - self.beat as i64 => s,
                    _ => {
                        let s = ((pos as f64 / self.beat).ceil() * self.beat).round() as i64;
                        self.start = Some(s);
                        s
                    }
                };
                for i in 0..n {
                    let s = pos + i as i64;
                    if s < start {
                        continue;
                    }
                    let k = if self.loop_len > 0 {
                        (s.rem_euclid(self.loop_len as i64)) as usize
                    } else {
                        (s - start) as usize
                    };
                    if k >= frames {
                        if self.loop_len == 0 {
                            self.done = true;
                            return;
                        }
                        continue;
                    }
                    let (a, b) = self.sample(k);
                    l[i] += a * g;
                    r[i] += b * g;
                }
            }
            _ => {
                for i in 0..n {
                    let lim = if self.loop_len > 0 { self.loop_len.min(frames) } else { frames };
                    if self.idx >= lim {
                        if self.loop_len == 0 {
                            self.done = true;
                            return;
                        }
                        self.idx = 0;
                    }
                    let (a, b) = self.sample(self.idx);
                    l[i] += a * g;
                    r[i] += b * g;
                    self.idx += 1;
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ramp(frames: usize) -> Arc<AudioBuf> {
        Arc::new(AudioBuf {
            channels: vec![(0..frames).map(|i| i as f32).collect()],
            frames,
        })
    }

    fn run(v: &mut PreviewVoice, song: Option<i64>, n: usize) -> Vec<f32> {
        let mut l = vec![0.0; n];
        let mut r = vec![0.0; n];
        v.render(song, &mut l, &mut r);
        assert_eq!(l, r);
        l
    }

    #[test]
    fn one_shot_without_playback_plays_and_ends() {
        let mut v = PreviewVoice::new(ramp(5), 1.0, 0, true, 0, 120.0, 100.0);
        assert_eq!(run(&mut v, None, 4), vec![0.0, 1.0, 2.0, 3.0]);
        assert_eq!(run(&mut v, None, 4), vec![4.0, 0.0, 0.0, 0.0]);
        assert!(v.finished());
    }

    #[test]
    fn synced_one_shot_starts_on_next_beat() {
        // 120 BPM bei 100 Hz: Schlag alle 50 Samples; Playback bei 140 → Einsatz bei 150
        let mut v = PreviewVoice::new(ramp(100), 1.0, 0, true, 0, 120.0, 100.0);
        let out = run(&mut v, Some(140), 14);
        assert!(out[..10].iter().all(|&x| x == 0.0));
        assert_eq!(&out[10..], &[0.0, 1.0, 2.0, 3.0]);
    }

    #[test]
    fn synced_loop_is_phase_locked_to_bar_one() {
        // Loop 100 Samples: bei Song-Position 250 (nach dem Einsatz bei 250) steht er bei 50
        let mut v = PreviewVoice::new(ramp(100), 1.0, 100, true, 0, 120.0, 100.0);
        let out = run(&mut v, Some(240), 13);
        assert!(out[..10].iter().all(|&x| x == 0.0));
        assert_eq!(&out[10..], &[50.0, 51.0, 52.0]);
        // Sprung zurück (Loop-Bereich): setzt auf dem nächsten Schlag wieder ein, in Phase
        let out = run(&mut v, Some(0), 3);
        assert_eq!(out, vec![0.0, 1.0, 2.0]);
    }

    #[test]
    fn standalone_loop_wraps() {
        let mut v = PreviewVoice::new(ramp(10), 0.5, 4, true, 2, 120.0, 100.0);
        assert_eq!(run(&mut v, None, 5), vec![1.0, 1.5, 0.0, 0.5, 1.0]);
        assert!(!v.finished());
    }
}
