//! Offline-Rendern für WAV-Export und Bounce in Place (Desktop-App).
//!
//! Gleicher Mix wie bei der Wiedergabe (Kanalzüge, Racks samt VST3/CLAP-Plugins, Sends, Routing-
//! Ordner, Laufzeitausgleich, Master-Sektion), nur nicht im Takt der Soundkarte, sondern so schnell
//! wie der Rechner kann, in einem eigenen Thread. Die Wiedergabe läuft unabhängig weiter: Der Job
//! hat eigene Kanäle, eigene Racks und eigene Plugin-Instanzen (aus dem gespeicherten Zustand,
//! im Offline-Modus geladen).
//!
//! Automation (Fader, Pan, Sends) rechnet die Oberfläche vorab als Tabelle: ein Wert je
//! AUTO_STEP Samples, dazwischen wird wie live über den Block gerampt.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::Arc;

use serde::Deserialize;

use super::engine::{build_tracks, MasterSpec, MixSpec};
use super::master::{Master, MasterGr};
use super::mix::{AudioBuf, Mix, TrackParams, AUX_COUNT, MAX_BLOCK};
use super::rack::Rack;
use crate::plugins::host::PluginHost;

/// Abstand der Automationswerte (Samples); zugleich die Blockgröße beim Rendern
pub const AUTO_STEP: usize = 256;

/// Fortschritt des laufenden Renderns in Promille (für die Statuszeile)
static PROGRESS: AtomicU32 = AtomicU32::new(0);
/// Läuft gerade ein Rendern? (eins zur Zeit)
static BUSY: AtomicBool = AtomicBool::new(false);

pub fn progress() -> Option<f32> {
    BUSY.load(Ordering::Relaxed).then(|| PROGRESS.load(Ordering::Relaxed) as f32 / 1000.0)
}

/// Auftrag aus der Oberfläche (NativeEngine.render)
#[derive(Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct RenderSpec {
    pub mix: MixSpec,
    /// Master-Sektion (Export); None = ohne (Bounce in Place)
    #[serde(default)]
    pub master: Option<MasterSpec>,
    /// Zeitleisten-Position des ersten Samples (s)
    pub start: f64,
    /// Länge des Ergebnisses (s)
    pub length: f64,
    /// Automation je Kanal: Kanal-ID → hochgeladener Puffer mit 4 Kanälen (Pegel, Pan, Send A,
    /// Send B), Werte bei start + k · AUTO_STEP Samples
    #[serde(default)]
    pub auto: HashMap<String, String>,
    /// Bounce vor dem Fader: Ausgang direkt hinter dem Rack
    #[serde(default)]
    pub direct: bool,
    /// Tempo für Plugins (Host-Sync)
    #[serde(default)]
    pub bpm: f64,
}

/// Automation eines Kanals
struct Auto {
    params: Arc<TrackParams>,
    table: Arc<AudioBuf>,
}

impl Auto {
    /// Werte zwischen Tabellenpunkt i und j (Anteil f) setzen
    fn store(&self, i: usize, j: usize, f: f32) {
        let v = |c: usize| {
            let d = &self.table.channels[c];
            d[i] + (d[j] - d[i]) * f
        };
        self.params.gain.store(v(0));
        self.params.pan.store(v(1));
        for s in 0..AUX_COUNT {
            self.params.sends[s].store(v(2 + s));
        }
    }
}

pub struct OfflineJob {
    mix: Box<Mix>,
    master: Option<Box<Master>>,
    master_gain: f32,
    autos: Vec<Auto>,
    start: i64,
    frames: usize,
    bpm: f64,
    sr: f64,
    /// Hält die eigenen Plugin-Instanzen, bis das Rendern fertig ist
    _plugins: PluginHost,
    _slot: Slot,
}

/// Belegt den Render-Platz; gibt ihn beim Fallenlassen frei
struct Slot;

impl Drop for Slot {
    fn drop(&mut self) {
        BUSY.store(false, Ordering::Release);
    }
}

impl OfflineJob {
    /// Baut den Mix für das Rendern (im Steuer-Thread der Engine; Plugins laden im Haupt-Thread)
    pub fn new(mut spec: RenderSpec, buffers: &mut HashMap<String, Arc<AudioBuf>>, sr: f64) -> Result<Self, String> {
        if BUSY.swap(true, Ordering::AcqRel) {
            return Err("Es wird schon gerendert".into());
        }
        let slot = Slot;
        PROGRESS.store(0, Ordering::Relaxed);
        let mut plugins = PluginHost::offline();
        for t in spec.mix.tracks.iter_mut().chain(spec.mix.returns.iter_mut()) {
            plugins.attach(&t.id, &mut t.fx, sr);
            plugins.attach(&t.id, &mut t.inst, sr);
        }
        if let Some(m) = &mut spec.master {
            plugins.attach("master", &mut m.fx, sr);
        }
        // Automationstabellen (aus dem Puffer-Speicher der Engine nehmen, sie gehören nur hierher)
        let tables: HashMap<String, Arc<AudioBuf>> = spec
            .auto
            .iter()
            .filter_map(|(id, buf)| Some((id.clone(), buffers.remove(buf)?)))
            .filter(|(_, t)| t.channels.len() >= 2 + AUX_COUNT && t.frames > 0)
            .collect();
        let mut autos = vec![];
        let (tracks, latency) = build_tracks(
            &spec.mix,
            buffers,
            sr,
            |t| {
                let p = Arc::new(TrackParams::new(t.gain, t.pan, 0));
                p.store_levels(t.gain, t.pan, t.bus, t.sends, t.pre, t.active);
                if let Some(table) = tables.get(&t.id) {
                    let a = Auto {
                        params: p.clone(),
                        table: table.clone(),
                    };
                    // Startwerte vor dem Bau des Kanals: der erste Block rampt nicht von den Reglern aus
                    a.store(0, 0, 0.0);
                    autos.push(a);
                }
                p
            },
            |_, units| Rack::new(units, sr, &mut HashMap::new()),
        );
        let tracks = tracks
            .into_iter()
            .map(|t| {
                let t = t.snapped();
                if spec.direct {
                    t.into_direct()
                } else {
                    t
                }
            })
            .collect();
        let mut mix = Box::new(Mix::new(tracks));
        mix.latency = latency;
        let master = spec.master.map(|m| {
            let rack = Box::new(Rack::new(&m.fx, sr, &mut HashMap::new()));
            let mut master = Box::new(Master::new(sr, rack));
            // MONO und VERGLEICH sind nur Abhöre
            let mut s = m.settings;
            s.mono = false;
            s.compare = None;
            master.set(&s);
            master.snap();
            master
        });
        Ok(Self {
            mix,
            master,
            master_gain: spec.mix.master_gain,
            autos,
            start: (spec.start * sr).round() as i64,
            frames: (spec.length * sr).ceil().max(1.0) as usize,
            bpm: spec.bpm,
            sr,
            _plugins: plugins,
            _slot: slot,
        })
    }

    /// Laufzeit von Spuren und Master: so viel wird mitgerendert und vorn abgeschnitten
    fn latency(&self) -> usize {
        self.mix.latency.max(0) as usize + self.master.as_ref().map_or(0, |m| m.latency())
    }

    /// Automationswerte für die Zeitleisten-Position `at` (Samples) setzen
    fn apply_auto(&self, at: i64) {
        let x = ((at - self.start) as f64 / AUTO_STEP as f64).max(0.0);
        for a in &self.autos {
            let len = a.table.frames;
            let i = (x.floor() as usize).min(len - 1);
            let j = (i + 1).min(len - 1);
            a.store(i, j, (x - i as f64).clamp(0.0, 1.0) as f32);
        }
    }

    /// Rendert und liefert die Samplerate (f64), dann links und rechts (je `frames` Samples, f32),
    /// alles little endian
    pub fn run(mut self) -> Vec<u8> {
        crate::plugins::mainthread::mark_audio(true);
        let lat = self.latency();
        let total = self.frames + lat;
        let frames = self.frames;
        // Gleich in die Antwort schreiben (kein zweiter Puffer: 5 min Stereo wären sonst 2 × 115 MB)
        let mut bytes = vec![0u8; 8 + frames * 8];
        bytes[..8].copy_from_slice(&self.sr.to_le_bytes());
        let (left, right) = bytes[8..].split_at_mut(frames * 4);
        let mut l = vec![0f32; MAX_BLOCK];
        let mut r = vec![0f32; MAX_BLOCK];
        let gr = MasterGr::default();
        let mut pos = self.start;
        let mut done = 0;
        while done < total {
            let n = (total - done).min(AUTO_STEP);
            // Am Fader liegt Audio von vor der Laufzeit der Spuren an (Ausgleich sitzt davor)
            self.apply_auto(pos + n as i64 - self.mix.latency);
            crate::plugins::set_transport(true, pos, self.bpm);
            let (bl, br) = (&mut l[..n], &mut r[..n]);
            bl.fill(0.0);
            br.fill(0.0);
            self.mix.render(pos, n, true, None, bl, br);
            if let Some(m) = &mut self.master {
                m.process(bl, br, self.master_gain, &gr);
                m.take_loudness(|_, _| {});
            }
            for i in 0..n {
                if let Some(o) = (done + i).checked_sub(lat) {
                    let fin = |v: f32| if v.is_finite() { v } else { 0.0 };
                    left[o * 4..o * 4 + 4].copy_from_slice(&fin(bl[i]).to_le_bytes());
                    right[o * 4..o * 4 + 4].copy_from_slice(&fin(br[i]).to_le_bytes());
                }
            }
            pos += n as i64;
            done += n;
            PROGRESS.store((done as u64 * 1000 / total as u64) as u32, Ordering::Relaxed);
        }
        crate::plugins::mainthread::mark_audio(false);
        bytes
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    /// Es rendert immer nur einer (BUSY): Tests nacheinander
    static SERIAL: Mutex<()> = Mutex::new(());

    const SR: f64 = 48_000.0;

    fn buffers(frames: usize) -> HashMap<String, Arc<AudioBuf>> {
        let mut b = HashMap::new();
        b.insert(
            "b1".to_string(),
            Arc::new(AudioBuf {
                channels: vec![vec![1.0; frames]],
                frames,
            }),
        );
        b
    }

    fn spec(extra: &str, track: &str) -> RenderSpec {
        let json = format!(
            r#"{{"mix":{{"tracks":[{{"id":"t1","gain":0.5,"pan":0,"stereo":false,
                "clips":[{{"buffer":"b1","start":0.5,"offset":0,"duration":0.5}}]{track}}}],"masterGain":1}},
              "start":0,"length":1.5,"bpm":120{extra}}}"#
        );
        serde_json::from_str(&json).unwrap()
    }

    fn render(spec: RenderSpec, bufs: &mut HashMap<String, Arc<AudioBuf>>) -> (Vec<f32>, Vec<f32>) {
        let job = OfflineJob::new(spec, bufs, SR).unwrap();
        let bytes = job.run();
        assert_eq!(f64::from_le_bytes(bytes[..8].try_into().unwrap()), SR);
        let v: Vec<f32> = bytes[8..].chunks_exact(4).map(|b| f32::from_le_bytes(b.try_into().unwrap())).collect();
        let n = v.len() / 2;
        (v[..n].to_vec(), v[n..].to_vec())
    }

    #[test]
    fn renders_clip_at_its_position_with_pan_law() {
        let _s = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        let mut b = buffers(24_000);
        let (l, r) = render(spec("", ""), &mut b);
        assert_eq!(l.len(), 72_000);
        let g = 0.5 * std::f32::consts::FRAC_1_SQRT_2;
        assert_eq!(l[23_999], 0.0);
        assert!((l[24_000] - g).abs() < 1e-6 && (r[30_000] - g).abs() < 1e-6);
        assert_eq!(l[48_000], 0.0);
        assert!(progress().is_none(), "Render-Platz wieder frei");
    }

    #[test]
    fn latency_is_rendered_and_cut_off() {
        let _s = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        let mut b = buffers(24_000);
        // TUBE DRIVE hat Laufzeit (Oversampling): der Clip muss trotzdem genau bei 0,5 s beginnen
        let tube = r#","fx":[{"id":"u1","type":"tube","on":true,"params":{"drive":0,"tone":0,"output":0,"mix":0}}]"#;
        let t: RenderSpec = spec("", tube);
        assert!(t.mix.tracks[0].fx[0].latency() > 0);
        let (l, _) = render(t, &mut b);
        let first = l.iter().position(|v| v.abs() > 1e-3).unwrap();
        assert!((23_990..=24_000).contains(&first), "erstes Sample bei {first}");
    }

    #[test]
    fn automation_table_drives_the_fader() {
        let _s = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        let mut b = buffers(24_000);
        // Pegel 0 bis 0,75 s, danach 1 (Pan 0, keine Sends)
        let count = 72_000 / AUTO_STEP + 2;
        let mut ch = vec![vec![0.0f32; count], vec![0.0; count], vec![0.0; count], vec![0.0; count]];
        for (k, v) in ch[0].iter_mut().enumerate() {
            *v = if k * AUTO_STEP >= 36_000 { 1.0 } else { 0.0 };
        }
        b.insert("a1".into(), Arc::new(AudioBuf { channels: ch, frames: count }));
        let (l, _) = render(spec(r#","auto":{"t1":"a1"}"#, ""), &mut b);
        assert!(!b.contains_key("a1"), "Tabelle wird nach dem Rendern vergessen");
        assert!(l[30_000].abs() < 1e-6);
        assert!((l[40_000] - std::f32::consts::FRAC_1_SQRT_2).abs() < 1e-6);
    }

    #[test]
    fn direct_bounce_is_unity_on_both_sides() {
        let _s = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        let mut b = buffers(24_000);
        let (l, r) = render(spec(r#","direct":true"#, ""), &mut b);
        assert!((l[30_000] - 1.0).abs() < 1e-6 && (r[30_000] - 1.0).abs() < 1e-6);
    }

    #[test]
    fn only_one_render_at_a_time() {
        let _s = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        let mut b = buffers(24_000);
        let job = OfflineJob::new(spec("", ""), &mut b, SR).unwrap();
        assert!(OfflineJob::new(spec("", ""), &mut b, SR).is_err());
        drop(job);
        assert!(OfflineJob::new(spec("", ""), &mut b, SR).is_ok());
    }
}

/// Mit echten Plugins (Pakete dragonfly-reverb, lsp-plugins-*): cargo test -- --ignored offline_real
#[cfg(test)]
mod real {
    use super::*;
    use crate::plugins::scan;

    #[test]
    #[ignore]
    fn offline_real_plugins_render_tail() {
        let found = scan::scan_all(None, true, None);
        for name in ["Dragonfly Room Reverb", "Dragonfly Plate Reverb"] {
            for e in found.plugins.iter().filter(|p| p.name == name) {
                let plugin = serde_json::json!({"format": e.format, "path": e.path, "id": e.id, "name": e.name});
                let fx = serde_json::json!([{"id":"u1","type":"plugin","on":true,"params":{},"plugin":plugin}]);
                let json = format!(
                    r#"{{"mix":{{"tracks":[{{"id":"t1","gain":1,"pan":0,"stereo":false,"fx":{fx},
                        "clips":[{{"buffer":"b1","start":0.1,"offset":0,"duration":0.01}}]}}],"masterGain":1}},
                      "start":0,"length":2,"bpm":120}}"#
                );
                let spec: RenderSpec = serde_json::from_str(&json).unwrap();
                let mut b = HashMap::new();
                b.insert(
                    "b1".to_string(),
                    Arc::new(AudioBuf {
                        channels: vec![vec![0.5; 480]],
                        frames: 480,
                    }),
                );
                let t0 = std::time::Instant::now();
                let job = OfflineJob::new(spec, &mut b, 48_000.0).unwrap_or_else(|e| panic!("{name}: {e}"));
                let bytes = job.run();
                let v: Vec<f32> = bytes[8..].chunks_exact(4).map(|b| f32::from_le_bytes(b.try_into().unwrap())).collect();
                let l = &v[..v.len() / 2];
                // Hall: 0,2 s nach dem 10-ms-Klick ist noch etwas zu hören
                let late = l[14_400..].iter().fold(0f32, |m, x| m.max(x.abs()));
                eprintln!(
                    "{:?} {name}: Ausklang ab 0,3 s {late:.5}, {:.0} ms",
                    e.format,
                    t0.elapsed().as_secs_f64() * 1000.0
                );
                assert!(late > 1e-4, "{name}: kein Hall im Export");
            }
        }
    }

    /// Instrument-Spur mit Surge XT: Noten aus der Spur-Beschreibung klingen im Export an ihrer Stelle
    #[test]
    #[ignore]
    fn offline_real_instrument_plays_notes() {
        let found = scan::scan_all(None, true, None);
        let mut n = 0;
        for e in found.plugins.iter().filter(|p| p.instrument && p.name == "Surge XT") {
            n += 1;
            let plugin = serde_json::json!({"format": e.format, "path": e.path, "id": e.id, "name": e.name});
            let inst = serde_json::json!([{"id":"inst","type":"plugin","on":true,"params":{},"plugin":plugin}]);
            let json = format!(
                r#"{{"mix":{{"tracks":[{{"id":"t1","gain":1,"pan":0,"stereo":true,"inst":{inst},
                    "notes":[{{"t":0.5,"d":0.25,"p":60,"v":100}},{{"t":1.0,"d":0.25,"p":67,"v":100}}],
                    "clips":[]}}],"masterGain":1}},
                  "start":0,"length":2,"bpm":120}}"#
            );
            let spec: RenderSpec = serde_json::from_str(&json).unwrap();
            let mut b = HashMap::new();
            let bytes = OfflineJob::new(spec, &mut b, 48_000.0).unwrap().run();
            let v: Vec<f32> = bytes[8..].chunks_exact(4).map(|b| f32::from_le_bytes(b.try_into().unwrap())).collect();
            let l = &v[..v.len() / 2];
            let peak = |a: usize, z: usize| l[a..z].iter().fold(0f32, |m, x| m.max(x.abs()));
            let before = peak(0, 23_900);
            let first = peak(24_000, 36_000);
            let second = peak(48_000, 60_000);
            eprintln!("{:?}: vor der Note {before:.5}, Note 1 {first:.3}, Note 2 {second:.3}", e.format);
            assert!(before < 1e-4, "klingt vor der ersten Note");
            assert!(first > 0.01 && second > 0.01, "Noten fehlen im Export");
        }
        assert!(n > 0, "Surge XT nicht installiert");
    }
}
