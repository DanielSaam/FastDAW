//! Kanalzug: EQ (Hochpass, Bänder, Tiefpass) und Kanal-Kompressor, 1:1 aus der Web-Version
//! übertragen (src/audio/stripdsp.ts, src/eq.ts biquadCoefs, src/audio/fxdsp.ts ChannelCompDsp),
//! damit die Desktop-App genauso klingt. Welche Filter mit welchen Werten laufen, rechnet weiter die
//! Oberfläche (eqFilters in eq.ts) und schickt sie fertig herüber: Die EQ-Modelle (BRIT, NASH 32)
//! gibt es so nur an einer Stelle.
//!
//! Echtzeit: keine Allokation, alles in festen Feldern.

use serde::Deserialize;

/// Höchstzahl der Filter eines Kanalzugs (HPF + 4 Bänder + LPF = 6)
pub const MAX_FILTERS: usize = 8;
/// Zeitkonstante für Reglerbewegungen und Überblendungen (s), wie SMOOTH_S in stripdsp.ts
const SMOOTH_S: f64 = 0.015;
/// Weiches Knie des Kanal-Kompressors (dB), wie CHANNEL_KNEE_DB in fxdsp.ts
const KNEE_DB: f64 = 3.0;
/// Längster Block, den eine Überblendung am Stück rechnet
const SCRATCH: usize = 2048;

#[derive(Clone, Copy, PartialEq, Debug, Default, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum FilterType {
    Highpass,
    Lowpass,
    #[default]
    Peaking,
    Lowshelf,
    Highshelf,
}

/// Wie FilterSetting in eq.ts (Q: Hoch-/Tiefpass in dB, Glocke linear, Shelf ignoriert)
#[derive(Clone, Copy, PartialEq, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FilterSetting {
    #[serde(rename = "type")]
    pub kind: FilterType,
    pub frequency: f64,
    #[serde(rename = "Q")]
    pub q: f64,
    pub gain: f64,
    /// filterActive: verändert der Filter das Signal?
    pub active: bool,
}

#[derive(Clone, Copy, PartialEq, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompSettings {
    pub on: bool,
    pub pre_eq: bool,
    pub threshold: f64,
    pub ratio: f64,
    pub attack: f64,
    pub release: f64,
    pub makeup: f64,
}

impl Default for CompSettings {
    fn default() -> Self {
        Self {
            on: false,
            pre_eq: false,
            threshold: -20.0,
            ratio: 4.0,
            attack: 3.0,
            release: 300.0,
            makeup: 0.0,
        }
    }
}

/// Alles, was der Kanalzug braucht; fest groß, damit es ohne Allokation in den Audio-Thread passt
#[derive(Clone, Copy, PartialEq, Debug, Default)]
pub struct StripSettings {
    /// Modell-ID als kleine Zahl (anderes Modell = neue Bänder ohne Gleiten)
    pub model: u8,
    pub eq_on: bool,
    pub count: usize,
    pub filters: [FilterSetting; MAX_FILTERS],
    pub comp: CompSettings,
}

/// So kommt der Kanalzug aus der Oberfläche
#[derive(Deserialize, Debug, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct StripSpec {
    pub model: String,
    pub eq_on: bool,
    pub filters: Vec<FilterSetting>,
    pub comp: CompSettings,
}

impl StripSpec {
    pub fn settings(&self) -> StripSettings {
        let mut s = StripSettings {
            model: match self.model.as_str() {
                "brit" => 1,
                "nash" => 2,
                _ => 0,
            },
            eq_on: self.eq_on,
            count: self.filters.len().min(MAX_FILTERS),
            comp: self.comp,
            ..Default::default()
        };
        s.filters[..s.count].copy_from_slice(&self.filters[..s.count]);
        s
    }
}

/// Koeffizienten [b0, b1, b2, a1, a2] nach der Web-Audio-Spezifikation (biquadCoefs in eq.ts)
pub fn biquad_coefs(s: &FilterSetting, sr: f64) -> [f64; 5] {
    use std::f64::consts::{PI, SQRT_2};
    let nyq = sr / 2.0;
    let f0 = s.frequency.min(nyq * 0.999);
    let w0 = 2.0 * PI * f0 / sr;
    let (sin, cos) = w0.sin_cos();
    let a = 10f64.powf(s.gain / 40.0);
    let (b0, b1, b2, a0, a1, a2);
    match s.kind {
        FilterType::Highpass | FilterType::Lowpass => {
            let alpha = sin / (2.0 * 10f64.powf(s.q / 20.0));
            if s.kind == FilterType::Highpass {
                b0 = (1.0 + cos) / 2.0;
                b1 = -(1.0 + cos);
                b2 = (1.0 + cos) / 2.0;
            } else {
                b0 = (1.0 - cos) / 2.0;
                b1 = 1.0 - cos;
                b2 = (1.0 - cos) / 2.0;
            }
            a0 = 1.0 + alpha;
            a1 = -2.0 * cos;
            a2 = 1.0 - alpha;
        }
        FilterType::Peaking => {
            let alpha = sin / (2.0 * s.q);
            b0 = 1.0 + alpha * a;
            b1 = -2.0 * cos;
            b2 = 1.0 - alpha * a;
            a0 = 1.0 + alpha / a;
            a1 = -2.0 * cos;
            a2 = 1.0 - alpha / a;
        }
        FilterType::Lowshelf | FilterType::Highshelf => {
            let alpha = sin / 2.0 * SQRT_2;
            let k = 2.0 * a.sqrt() * alpha;
            let sign = if s.kind == FilterType::Lowshelf { 1.0 } else { -1.0 };
            b0 = a * (a + 1.0 - sign * (a - 1.0) * cos + k);
            b1 = sign * 2.0 * a * (a - 1.0 - sign * (a + 1.0) * cos);
            b2 = a * (a + 1.0 - sign * (a - 1.0) * cos - k);
            a0 = a + 1.0 + sign * (a - 1.0) * cos + k;
            a1 = -sign * 2.0 * (a - 1.0 + sign * (a + 1.0) * cos);
            a2 = a + 1.0 + sign * (a - 1.0) * cos - k;
        }
    }
    [b0 / a0, b1 / a0, b2 / a0, a1 / a0, a2 / a0]
}

/// Pegelreduktion (dB) mit weichem Knie (kneeReduction in fxdsp.ts)
pub fn knee_reduction(over: f64, ratio: f64, knee: f64) -> f64 {
    let s = 1.0 - 1.0 / ratio;
    if knee > 0.0 && over > -knee / 2.0 && over < knee / 2.0 {
        let x = over + knee / 2.0;
        return s * x * x / (2.0 * knee);
    }
    if over <= 0.0 {
        0.0
    } else {
        s * over
    }
}

fn coef(seconds: f64, sr: f64) -> f64 {
    (-1.0 / (seconds * sr).max(1.0)).exp()
}

fn lin(db: f64) -> f64 {
    10f64.powf(db / 20.0)
}

fn to_db(x: f64) -> f64 {
    if x > 1e-6 {
        20.0 * x.log10()
    } else {
        -120.0
    }
}

/// Kanal-Kompressor (ChannelCompDsp in fxdsp.ts)
#[derive(Clone)]
pub struct CompDsp {
    sr: f64,
    threshold: f64,
    ratio: f64,
    att: f64,
    rel: f64,
    makeup_target: f64,
    makeup: f64,
    env: f64,
}

impl CompDsp {
    pub fn new(sr: f64) -> Self {
        Self {
            sr,
            threshold: -20.0,
            ratio: 4.0,
            att: 0.0,
            rel: 0.0,
            makeup_target: 1.0,
            makeup: 1.0,
            env: 0.0,
        }
    }

    pub fn set(&mut self, c: &CompSettings) {
        self.threshold = c.threshold;
        self.ratio = c.ratio.max(1.0);
        self.att = coef(c.attack / 1000.0, self.sr);
        self.rel = coef(c.release / 1000.0, self.sr);
        self.makeup_target = lin(c.makeup + 0.6 * knee_reduction(-self.threshold, self.ratio, KNEE_DB));
    }

    pub fn reset(&mut self) {
        self.env = 0.0;
        self.makeup = self.makeup_target;
    }

    /// Rechnet an Ort und Stelle; r = None bei Mono. Liefert die größte Reduktion (dB).
    pub fn process(&mut self, l: &mut [f32], mut r: Option<&mut [f32]>, n: usize) -> f64 {
        let floor = self.threshold - KNEE_DB / 2.0;
        let mut env = self.env;
        let mut mk = self.makeup;
        let step = (self.makeup_target - mk) / n as f64;
        let mut max_gr = 0.0f64;
        for i in 0..n {
            let a = (l[i] as f64).abs();
            let peak = match &r {
                Some(r) => a.max((r[i] as f64).abs()),
                None => a,
            };
            let in_db = to_db(peak);
            let target = if in_db > floor {
                knee_reduction(in_db - self.threshold, self.ratio, KNEE_DB)
            } else {
                0.0
            };
            env = if target > env {
                target + (env - target) * self.att
            } else {
                target + (env - target) * self.rel
            };
            if env < 1e-9 {
                env = 0.0;
            }
            if env > max_gr {
                max_gr = env;
            }
            mk += step;
            let g = if env > 0.0 { 10f64.powf(-env / 20.0) * mk } else { mk };
            l[i] = (l[i] as f64 * g) as f32;
            if let Some(r) = &mut r {
                r[i] = (r[i] as f64 * g) as f32;
            }
        }
        self.env = env;
        self.makeup = self.makeup_target;
        max_gr
    }
}

#[derive(Clone, Copy, Default)]
struct Slot {
    target: FilterSetting,
    cur: FilterSetting,
    wanted: bool,
    live: bool,
    coefs: [f64; 5],
    /// x1, x2, y1, y2 je Kanal
    state: [f64; 8],
}

/// Kanalzug-DSP (ChannelStripDsp in stripdsp.ts)
pub struct StripDsp {
    sr: f64,
    slots: [Slot; MAX_FILTERS],
    count: usize,
    model: u8,
    comp: CompDsp,
    pre_eq: bool,
    eq_mix: f64,
    eq_target: f64,
    comp_mix: f64,
    comp_target: f64,
    first: bool,
    scratch: Box<[[f32; SCRATCH]; 2]>,
    /// Größte Reduktion seit dem letzten Auslesen
    pub reduction: f32,
}

impl StripDsp {
    pub fn new(sr: f64) -> Self {
        Self {
            sr,
            slots: [Slot::default(); MAX_FILTERS],
            count: 0,
            model: 255,
            comp: CompDsp::new(sr),
            pre_eq: false,
            eq_mix: 0.0,
            eq_target: 0.0,
            comp_mix: 0.0,
            comp_target: 0.0,
            first: true,
            scratch: Box::new([[0.0; SCRATCH]; 2]),
            reduction: 0.0,
        }
    }

    pub fn set(&mut self, p: &StripSettings) {
        if p.model != self.model || p.count != self.count {
            self.model = p.model;
            self.count = p.count;
            for i in 0..p.count {
                self.slots[i] = Slot {
                    target: p.filters[i],
                    cur: p.filters[i],
                    ..Default::default()
                };
            }
        }
        for i in 0..p.count {
            let f = p.filters[i];
            let s = &mut self.slots[i];
            s.target = f;
            s.wanted = f.active;
            if (s.wanted && !s.live) || s.cur.kind != f.kind || self.first {
                if !s.live {
                    s.state = [0.0; 8];
                }
                s.cur = f;
                s.live = s.wanted;
                s.coefs = biquad_coefs(&s.cur, self.sr);
            }
        }
        self.comp.set(&p.comp);
        self.pre_eq = p.comp.pre_eq;
        self.eq_target = if p.eq_on { 1.0 } else { 0.0 };
        self.comp_target = if p.comp.on { 1.0 } else { 0.0 };
        if self.first {
            self.eq_mix = self.eq_target;
            self.comp_mix = self.comp_target;
            self.first = false;
        }
    }

    /// Kompressor ohne Vorgeschichte im Zielzustand (Export: die Aufholverstärkung gleitet sonst im
    /// ersten Block von 1 aus, im Browser-Export beginnt sie gleich am Ziel)
    pub fn snap(&mut self) {
        self.comp.reset();
    }

    /// Ein Block an Ort und Stelle; r = None bei Mono-Spuren
    pub fn process(&mut self, l: &mut [f32], mut r: Option<&mut [f32]>, n: usize) {
        let mut done = 0;
        while done < n {
            let m = (n - done).min(SCRATCH);
            let k = (-(m as f64) / (SMOOTH_S * self.sr)).exp();
            let lb = &mut l[done..done + m];
            let mut rb = r.as_mut().map(|r| &mut r[done..done + m]);
            let gr = if self.pre_eq {
                let gr = self.dyn_stage(lb, rb.as_deref_mut(), m, k);
                self.eq_stage(lb, rb.as_deref_mut(), m, k);
                gr
            } else {
                self.eq_stage(lb, rb.as_deref_mut(), m, k);
                self.dyn_stage(lb, rb, m, k)
            };
            self.reduction = self.reduction.max(gr as f32);
            done += m;
        }
    }

    fn glide(cur: f64, target: f64, k: f64) -> f64 {
        let v = target + (cur - target) * k;
        if (v - target).abs() < 1e-4 {
            target
        } else {
            v
        }
    }

    fn eq_stage(&mut self, l: &mut [f32], r: Option<&mut [f32]>, n: usize, k: f64) {
        let from = self.eq_mix;
        let to = Self::glide(from, self.eq_target, k);
        self.eq_mix = to;
        if from == 0.0 && to == 0.0 {
            return;
        }
        self.glide_filters(k);
        if from == 1.0 && to == 1.0 {
            self.filter(l, r, n);
            return;
        }
        let [sl, sr] = &mut *self.scratch;
        sl[..n].copy_from_slice(&l[..n]);
        let stereo = r.is_some();
        if let Some(r) = &r {
            sr[..n].copy_from_slice(&r[..n]);
        }
        let (sl, sr) = (&mut sl[..n], &mut sr[..n]);
        filter_slots(&mut self.slots[..self.count], sl, if stereo { Some(sr) } else { None }, n);
        blend(l, &self.scratch[0], n, from, to);
        if let Some(r) = r {
            blend(r, &self.scratch[1], n, from, to);
        }
    }

    fn dyn_stage(&mut self, l: &mut [f32], r: Option<&mut [f32]>, n: usize, k: f64) -> f64 {
        let from = self.comp_mix;
        let to = Self::glide(from, self.comp_target, k);
        self.comp_mix = to;
        if from == 0.0 && to == 0.0 {
            self.comp.reset();
            return 0.0;
        }
        if from == 1.0 && to == 1.0 {
            return self.comp.process(l, r, n);
        }
        let [sl, sr] = &mut *self.scratch;
        sl[..n].copy_from_slice(&l[..n]);
        let stereo = r.is_some();
        if let Some(r) = &r {
            sr[..n].copy_from_slice(&r[..n]);
        }
        let gr = self.comp.process(&mut sl[..n], if stereo { Some(&mut sr[..n]) } else { None }, n);
        blend(l, &self.scratch[0], n, from, to);
        if let Some(r) = r {
            blend(r, &self.scratch[1], n, from, to);
        }
        gr * to
    }

    fn glide_filters(&mut self, k: f64) {
        let sr = self.sr;
        for s in &mut self.slots[..self.count] {
            if !s.live {
                continue;
            }
            let (c, t) = (&mut s.cur, s.target);
            if c.frequency == t.frequency && c.q == t.q && c.gain == t.gain {
                if !s.wanted {
                    s.live = false;
                }
                continue;
            }
            c.frequency = near(t.frequency + (c.frequency - t.frequency) * k, t.frequency, t.frequency * 1e-4);
            c.q = near(t.q + (c.q - t.q) * k, t.q, 1e-4);
            c.gain = near(t.gain + (c.gain - t.gain) * k, t.gain, 1e-3);
            s.coefs = biquad_coefs(c, sr);
        }
    }

    fn filter(&mut self, l: &mut [f32], r: Option<&mut [f32]>, n: usize) {
        filter_slots(&mut self.slots[..self.count], l, r, n);
    }
}

fn filter_slots(slots: &mut [Slot], l: &mut [f32], mut r: Option<&mut [f32]>, n: usize) {
    for s in slots {
        if !s.live {
            continue;
        }
        biquad(l, n, &s.coefs, &mut s.state, 0);
        if let Some(r) = &mut r {
            biquad(r, n, &s.coefs, &mut s.state, 4);
        }
    }
}

fn near(v: f64, target: f64, eps: f64) -> f64 {
    if (v - target).abs() <= eps {
        target
    } else {
        v
    }
}

/// Direktform I wie BiquadFilterNode in Chrome (Zustände in f64)
fn biquad(x: &mut [f32], n: usize, c: &[f64; 5], st: &mut [f64; 8], o: usize) {
    let [b0, b1, b2, a1, a2] = *c;
    let (mut x1, mut x2, mut y1, mut y2) = (st[o], st[o + 1], st[o + 2], st[o + 3]);
    for v in x.iter_mut().take(n) {
        let xi = *v as f64;
        let mut y = b0 * xi + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
        if y < 1e-25 && y > -1e-25 {
            y = 0.0;
        }
        x2 = x1;
        x1 = xi;
        y2 = y1;
        y1 = y;
        *v = y as f32;
    }
    st[o] = x1;
    st[o + 1] = x2;
    st[o + 2] = y1;
    st[o + 3] = y2;
}

/// dry (in d) zu wet überblenden, Anteil linear von a nach b über den Block
fn blend(d: &mut [f32], wet: &[f32], n: usize, a: f64, b: f64) {
    let step = (b - a) / n as f64;
    let mut m = a;
    for i in 0..n {
        m += step;
        // Wie in JS: in doppelter Genauigkeit rechnen, als f32 ablegen
        d[i] = (d[i] as f64 + (wet[i] as f64 - d[i] as f64) * m) as f32;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::Engine;

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Change {
        block: usize,
        strip: StripSpec,
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Run {
        settings: Vec<Change>,
        out_l: String,
        out_r: Option<String>,
        gr: Vec<f64>,
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Fixture {
        sample_rate: f64,
        block: usize,
        in_l: String,
        in_r: String,
        stereo: Run,
        mono: Run,
    }

    fn floats(b64: &str) -> Vec<f32> {
        let bytes = base64::engine::general_purpose::STANDARD.decode(b64).unwrap();
        bytes.chunks_exact(4).map(|c| f32::from_le_bytes(c.try_into().unwrap())).collect()
    }

    /// Vergleicht mit der Web-Version (Referenz aus scripts/strip-fixture.ts): EQ an/aus,
    /// Gleiten, PRE EQ, Kompressor an/aus, Modellwechsel BRIT → NASH mit Tiefpass.
    fn check(run: &Run, fx: &Fixture, stereo: bool) {
        let mut l = floats(&fx.in_l);
        let mut r = floats(&fx.in_r);
        let mut dsp = StripDsp::new(fx.sample_rate);
        let blocks = l.len() / fx.block;
        let mut gr = vec![];
        for b in 0..blocks {
            if let Some(c) = run.settings.iter().find(|c| c.block == b) {
                dsp.set(&c.strip.settings());
            }
            let o = b * fx.block;
            dsp.reduction = 0.0;
            let lb = &mut l[o..o + fx.block];
            if stereo {
                dsp.process(lb, Some(&mut r[o..o + fx.block]), fx.block);
            } else {
                dsp.process(lb, None, fx.block);
            }
            gr.push(dsp.reduction as f64);
        }
        let want_l = floats(&run.out_l);
        let worst = |got: &[f32], want: &[f32]| got.iter().zip(want).map(|(a, b)| (a - b).abs()).fold(0.0f32, f32::max);
        let wl = worst(&l, &want_l);
        let wr = run.out_r.as_ref().map_or(0.0, |o| worst(&r, &floats(o)));
        let wg = gr.iter().zip(&run.gr).map(|(a, b)| (a - b).abs()).fold(0.0f64, f64::max);
        eprintln!("{}: größte Abweichung L {wl:e}, R {wr:e}, GR {wg:e} dB", if stereo { "stereo" } else { "mono" });
        assert!(wl < 1e-5 && wr < 1e-5, "Signal weicht ab: L {wl}, R {wr}");
        assert!(wg < 1e-3, "Pegelreduktion weicht ab: {wg} dB");
    }

    #[test]
    fn matches_web_version() {
        let fx: Fixture = serde_json::from_str(include_str!("../../tests/fixtures/strip.json")).unwrap();
        check(&fx.stereo, &fx, true);
        check(&fx.mono, &fx, false);
    }

    #[test]
    fn neutral_strip_passes_signal_unchanged() {
        let mut dsp = StripDsp::new(48000.0);
        let spec = StripSpec {
            model: "brit".into(),
            eq_on: true,
            filters: vec![],
            comp: CompSettings::default(),
        };
        dsp.set(&spec.settings());
        let mut x: Vec<f32> = (0..256).map(|i| (i as f32 * 0.1).sin()).collect();
        let want = x.clone();
        dsp.process(&mut x, None, 256);
        assert_eq!(x, want);
    }
}
