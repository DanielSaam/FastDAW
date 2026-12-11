//! Parameter des KOLOSS (Spiegel von src/midi/koloss/params.ts). Die Oberfläche schickt sie schon
//! bereinigt (normalizeKoloss); hier wird nur noch gegen Unsinn abgesichert.

use serde::Deserialize;

#[derive(Deserialize, Debug, Clone)]
pub struct KOsc {
    pub on: bool,
    pub table: usize,
    pub pos: f64,
    pub oct: f64,
    pub semi: f64,
    pub fine: f64,
    pub uni: usize,
    pub detune: f64,
    pub spread: f64,
    pub level: f64,
    pub pan: f64,
    pub rnd: bool,
}

#[derive(Deserialize, Debug, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum SubShape {
    Sine,
    Tri,
    Square,
}

#[derive(Deserialize, Debug, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum FilterType {
    Lp12,
    Lp24,
    Hp12,
    Bp,
    Notch,
    Dirty,
}

#[derive(Deserialize, Debug, Clone)]
pub struct KFilter {
    pub on: bool,
    #[serde(rename = "type")]
    pub kind: FilterType,
    pub cutoff: f64,
    pub reso: f64,
    pub drive: f64,
    pub env: f64,
    pub key: f64,
}

#[derive(Deserialize, Debug, Clone, Copy)]
pub struct KEnv {
    pub a: f64,
    pub d: f64,
    pub s: f64,
    pub r: f64,
}

#[derive(Deserialize, Debug, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum LfoShape {
    Sine,
    Tri,
    Saw,
    Ramp,
    Square,
    Sh,
    Smooth,
}

#[derive(Deserialize, Debug, Clone, Copy)]
pub struct KLfo {
    pub shape: LfoShape,
    pub rate: f64,
    pub sync: usize,
    pub retrig: bool,
    pub fade: f64,
}

#[derive(Deserialize, Debug, Clone, Copy, PartialEq, Eq)]
pub enum ModSource {
    #[serde(rename = "none")]
    None,
    #[serde(rename = "env2")]
    Env2,
    #[serde(rename = "env3")]
    Env3,
    #[serde(rename = "lfo1")]
    Lfo1,
    #[serde(rename = "lfo2")]
    Lfo2,
    #[serde(rename = "lfo3")]
    Lfo3,
    #[serde(rename = "vel")]
    Vel,
    #[serde(rename = "key")]
    Key,
    #[serde(rename = "rand")]
    Rand,
    #[serde(rename = "m1")]
    M1,
    #[serde(rename = "m2")]
    M2,
    #[serde(rename = "m3")]
    M3,
    #[serde(rename = "m4")]
    M4,
}

impl ModSource {
    /// Platz im Quellen-Feld einer Stimme (wie SRC_INDEX in engine.ts)
    pub fn index(self) -> Option<usize> {
        use ModSource::*;
        Some(match self {
            None => return Option::None,
            Env2 => 0,
            Env3 => 1,
            Lfo1 => 2,
            Lfo2 => 3,
            Lfo3 => 4,
            Vel => 5,
            Key => 6,
            Rand => 7,
            M1 => 8,
            M2 => 9,
            M3 => 10,
            M4 => 11,
        })
    }

    pub fn macro_index(self) -> Option<usize> {
        match self {
            ModSource::M1 => Some(0),
            ModSource::M2 => Some(1),
            ModSource::M3 => Some(2),
            ModSource::M4 => Some(3),
            _ => None,
        }
    }
}

/// Ziele in derselben Reihenfolge wie MOD_DESTS
#[derive(Deserialize, Debug, Clone, Copy, PartialEq, Eq)]
pub enum ModDest {
    #[serde(rename = "none")]
    None,
    #[serde(rename = "pitch")]
    Pitch,
    #[serde(rename = "aPos")]
    APos,
    #[serde(rename = "aPitch")]
    APitch,
    #[serde(rename = "aLevel")]
    ALevel,
    #[serde(rename = "aDetune")]
    ADetune,
    #[serde(rename = "bPos")]
    BPos,
    #[serde(rename = "bPitch")]
    BPitch,
    #[serde(rename = "bLevel")]
    BLevel,
    #[serde(rename = "bDetune")]
    BDetune,
    #[serde(rename = "fm")]
    Fm,
    #[serde(rename = "sub")]
    Sub,
    #[serde(rename = "noise")]
    Noise,
    #[serde(rename = "f1Cut")]
    F1Cut,
    #[serde(rename = "f1Reso")]
    F1Reso,
    #[serde(rename = "f1Drive")]
    F1Drive,
    #[serde(rename = "f2Cut")]
    F2Cut,
    #[serde(rename = "f2Reso")]
    F2Reso,
    #[serde(rename = "pan")]
    Pan,
    #[serde(rename = "amp")]
    Amp,
    #[serde(rename = "lfo1Rate")]
    Lfo1Rate,
    #[serde(rename = "lfo2Rate")]
    Lfo2Rate,
    #[serde(rename = "g_dist")]
    GDist,
    #[serde(rename = "g_chorus")]
    GChorus,
    #[serde(rename = "g_delay")]
    GDelay,
    #[serde(rename = "g_reverb")]
    GReverb,
}

pub const ND: usize = 26;

#[derive(Deserialize, Debug, Clone, Copy)]
pub struct KMod {
    pub src: ModSource,
    pub dst: ModDest,
    pub amt: f64,
}

#[derive(Deserialize, Debug, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum ArpMode {
    Up,
    Down,
    Updown,
    Order,
    Random,
    Chord,
}

#[derive(Deserialize, Debug, Clone, Copy)]
pub struct KArp {
    pub on: bool,
    pub mode: ArpMode,
    pub rate: usize,
    pub oct: usize,
    pub gate: f64,
    pub swing: f64,
}

#[derive(Deserialize, Debug, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum FmMode {
    Off,
    Fm,
    Ring,
}

#[derive(Deserialize, Debug, Clone, Copy)]
pub struct KSub {
    pub on: bool,
    pub shape: SubShape,
    pub oct: f64,
    pub level: f64,
}

#[derive(Deserialize, Debug, Clone, Copy)]
pub struct KNoise {
    pub on: bool,
    pub color: f64,
    pub level: f64,
}

#[derive(Deserialize, Debug, Clone, Copy)]
pub struct KDist {
    pub on: bool,
    pub drive: f64,
    pub tone: f64,
    pub mix: f64,
}

#[derive(Deserialize, Debug, Clone, Copy)]
pub struct KChorus {
    pub on: bool,
    pub rate: f64,
    pub depth: f64,
    pub mix: f64,
}

#[derive(Deserialize, Debug, Clone, Copy)]
pub struct KPhaser {
    pub on: bool,
    pub rate: f64,
    pub depth: f64,
    pub fb: f64,
    pub mix: f64,
}

#[derive(Deserialize, Debug, Clone, Copy)]
pub struct KDelay {
    pub on: bool,
    pub sync: usize,
    pub fb: f64,
    pub tone: f64,
    pub ping: bool,
    pub mix: f64,
}

#[derive(Deserialize, Debug, Clone, Copy)]
pub struct KReverb {
    pub on: bool,
    pub size: f64,
    pub damp: f64,
    pub mix: f64,
}

#[derive(Deserialize, Debug, Clone, Copy)]
pub struct KFx {
    pub dist: KDist,
    pub chorus: KChorus,
    pub phaser: KPhaser,
    pub delay: KDelay,
    pub reverb: KReverb,
}

#[derive(Deserialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct KolossParams {
    pub a: KOsc,
    pub b: KOsc,
    pub fm_mode: FmMode,
    pub fm: f64,
    pub sub: KSub,
    pub noise: KNoise,
    pub f1: KFilter,
    pub f2: KFilter,
    pub serial: bool,
    pub balance: f64,
    pub env1: KEnv,
    pub env2: KEnv,
    pub env3: KEnv,
    pub lfo1: KLfo,
    pub lfo2: KLfo,
    pub lfo3: KLfo,
    pub mods: Vec<KMod>,
    pub macros: Vec<f64>,
    pub poly: usize,
    pub mono: bool,
    pub glide: f64,
    pub vel: f64,
    pub arp: KArp,
    pub fx: KFx,
    pub level: f64,
}

pub const POLY_MAX: usize = 16;
pub const UNI_MAX: usize = 8;

/// Notenwerte in Vierteln (SYNC in params.ts)
pub const SYNC_BEATS: [f64; 16] = [
    0.0,
    16.0,
    8.0,
    4.0,
    2.0,
    4.0 / 3.0,
    1.5,
    1.0,
    2.0 / 3.0,
    0.75,
    0.5,
    1.0 / 3.0,
    0.375,
    0.25,
    1.0 / 6.0,
    0.125,
];

impl KolossParams {
    /// Absichern gegen Werte, die den Audio-Thread aus dem Tritt bringen könnten (Indizes, Längen)
    pub fn sanitize(&mut self) {
        for o in [&mut self.a, &mut self.b] {
            o.table = o.table.min(9);
            o.uni = o.uni.clamp(1, UNI_MAX);
        }
        for l in [&mut self.lfo1, &mut self.lfo2, &mut self.lfo3] {
            l.sync = l.sync.min(SYNC_BEATS.len() - 1);
        }
        self.arp.rate = self.arp.rate.clamp(1, SYNC_BEATS.len() - 1);
        self.arp.oct = self.arp.oct.clamp(1, 4);
        self.fx.delay.sync = self.fx.delay.sync.clamp(1, SYNC_BEATS.len() - 1);
        self.poly = self.poly.clamp(1, POLY_MAX);
        self.macros.resize(4, 0.0);
        self.mods.truncate(8);
    }
}
