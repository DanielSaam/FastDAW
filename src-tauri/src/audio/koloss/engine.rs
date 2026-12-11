//! Klangerzeugung des KOLOSS (Spiegel von src/midi/koloss/engine.ts), damit live gespielte Tasten
//! in der Desktop-App über das Audio-Interface (ASIO/JACK/PipeWire) klingen. Die MIDI-Clips rechnet
//! weiterhin die Oberfläche vorab; hier läuft nur das Live-Spiel. Gleiche Formeln, gleicher Zufall,
//! damit es genauso klingt wie im Browser (Abgleich: tests/fixtures/koloss.json).
//!
//! Im Audio-Thread wird kein Speicher angelegt: Stimmen, Effekte und Tabellen stehen beim Bau fest.

use std::f64::consts::PI;

use super::fx::{fx_tail, sat, FxChain, FxMods};
use super::params::{ArpMode, FilterType, FmMode, KEnv, KFilter, KLfo, KOsc, KolossParams, LfoShape, ModDest, SubShape, ND, POLY_MAX, SYNC_BEATS, UNI_MAX};
use super::tables::{level_for, tables, FRAMES};

const BLOCK: usize = 16;

fn mtof(p: f64) -> f64 {
    440.0 * 2f64.powf((p - 69.0) / 12.0)
}

fn exp_coef(t: f64, sr: f64) -> f64 {
    (-6.9 / (t * sr).max(1.0)).exp()
}

fn clamp01(v: f64) -> f64 {
    v.clamp(0.0, 1.0)
}

/// ToUint32 aus JavaScript (Rest modulo 2^32 der abgeschnittenen Zahl)
fn js_u32(x: f64) -> u32 {
    if !x.is_finite() {
        return 0;
    }
    x.trunc().rem_euclid(4294967296.0) as u32
}

fn hash01(n: f64) -> f64 {
    let mut x = js_u32(n * 2654435761.0) ^ 0x9e3779b9;
    x = (x ^ (x >> 16)).wrapping_mul(0x85ebca6b);
    x = (x ^ (x >> 13)).wrapping_mul(0xc2b2ae35);
    (x ^ (x >> 16)) as f64 / 4294967296.0
}

fn lfo_shape(shape: LfoShape, ph: f64, seed: f64) -> f64 {
    let c = ph.floor();
    let x = ph - c;
    match shape {
        LfoShape::Sine => (2.0 * PI * x).sin(),
        LfoShape::Tri => 1.0 - 4.0 * (((x + 0.25) % 1.0) - 0.5).abs(),
        LfoShape::Saw => 1.0 - 2.0 * x,
        LfoShape::Ramp => 2.0 * x - 1.0,
        LfoShape::Square => {
            if x < 0.5 {
                1.0
            } else {
                -1.0
            }
        }
        LfoShape::Sh => hash01(c + seed) * 2.0 - 1.0,
        LfoShape::Smooth => {
            let a = hash01(c + seed);
            let b = hash01(c + 1.0 + seed);
            let t = (1.0 - (PI * x).cos()) * 0.5;
            (a + (b - a) * t) * 2.0 - 1.0
        }
    }
}

#[derive(Default)]
struct Env {
    stage: u8,
    v: f64,
    atk: f64,
    dc: f64,
    rc: f64,
    s: f64,
}

impl Env {
    fn set(&mut self, e: &KEnv, sr: f64) {
        self.atk = 1.0 / (e.a * sr).max(1.0);
        self.dc = exp_coef(e.d, sr);
        self.rc = exp_coef(e.r, sr);
        self.s = e.s;
    }

    fn gate(&mut self) {
        self.stage = 1;
    }

    fn release(&mut self) {
        if self.stage != 0 {
            self.stage = 3;
        }
    }

    #[inline]
    fn next(&mut self) -> f64 {
        match self.stage {
            1 => {
                self.v += self.atk;
                if self.v >= 1.0 {
                    self.v = 1.0;
                    self.stage = 2;
                }
            }
            2 => self.v = self.s + (self.v - self.s) * self.dc,
            3 => {
                self.v *= self.rc;
                if self.v < 1e-5 {
                    self.v = 0.0;
                    self.stage = 0;
                }
            }
            _ => {}
        }
        self.v
    }
}

struct Filter {
    s: [f64; 8],
    a1: f64,
    a2: f64,
    a3: f64,
    k: f64,
    b1: f64,
    b2: f64,
    b3: f64,
    pre: f64,
    post: f64,
    kind: FilterType,
    out_l: f64,
    out_r: f64,
    last_fc: f64,
    last_reso: f64,
    last_drive: f64,
}

impl Filter {
    fn new() -> Self {
        Filter {
            s: [0.0; 8],
            a1: 0.0,
            a2: 0.0,
            a3: 0.0,
            k: 2.0,
            b1: 0.0,
            b2: 0.0,
            b3: 0.0,
            pre: 1.0,
            post: 1.0,
            kind: FilterType::Lp24,
            out_l: 0.0,
            out_r: 0.0,
            last_fc: -1.0,
            last_reso: -1.0,
            last_drive: -1.0,
        }
    }

    fn reset(&mut self) {
        self.s = [0.0; 8];
        self.last_fc = -1.0;
    }

    fn setup(&mut self, kind: FilterType, fc: f64, reso: f64, drive: f64, sr: f64) {
        if fc == self.last_fc && reso == self.last_reso && drive == self.last_drive && kind == self.kind {
            return;
        }
        self.last_fc = fc;
        self.last_reso = reso;
        self.last_drive = drive;
        self.kind = kind;
        let g = ((PI * fc) / sr).tan();
        let r = reso.clamp(0.0, 1.0);
        let lp = matches!(kind, FilterType::Lp24 | FilterType::Dirty);
        self.k = 2.0 - 1.96 * r * if lp { 1.0 } else { 0.98 };
        self.a1 = 1.0 / (1.0 + g * (g + self.k));
        self.a2 = g * self.a1;
        self.a3 = g * self.a2;
        let kb = 1.41;
        self.b1 = 1.0 / (1.0 + g * (g + kb));
        self.b2 = g * self.b1;
        self.b3 = g * self.b2;
        let d = if kind == FilterType::Dirty { 0.35 + drive } else { drive };
        self.pre = 1.0 + d * d * 8.0;
        self.post = if d > 0.0 { 1.0 / (1.0 + d * 1.6) } else { 1.0 };
    }

    #[inline]
    fn run(&mut self, mut xl: f64, mut xr: f64) {
        if self.pre != 1.0 {
            xl = sat(xl * self.pre) * self.post * 1.4;
            xr = sat(xr * self.pre) * self.post * 1.4;
        }
        let (a1, a2, a3, k) = (self.a1, self.a2, self.a3, self.k);
        let s = &mut self.s;
        match self.kind {
            FilterType::Lp24 | FilterType::Dirty => {
                let dirty = self.kind == FilterType::Dirty;
                let (b1, b2, b3) = (self.b1, self.b2, self.b3);
                for (c, x0) in [(0usize, xl), (4usize, xr)] {
                    let mut v3 = x0 - s[c + 1];
                    let mut v1 = b1 * s[c] + b2 * v3;
                    let mut v2 = s[c + 1] + b2 * s[c] + b3 * v3;
                    s[c] = 2.0 * v1 - s[c];
                    s[c + 1] = 2.0 * v2 - s[c + 1];
                    let x = if dirty { sat(v2 * 1.5) } else { v2 };
                    v3 = x - s[c + 3];
                    v1 = a1 * s[c + 2] + a2 * v3;
                    v2 = s[c + 3] + a2 * s[c + 2] + a3 * v3;
                    s[c + 2] = 2.0 * v1 - s[c + 2];
                    s[c + 3] = 2.0 * v2 - s[c + 3];
                    if c == 0 {
                        self.out_l = v2;
                    } else {
                        self.out_r = v2;
                    }
                }
            }
            kind => {
                for (c, x0) in [(0usize, xl), (4usize, xr)] {
                    let v3 = x0 - s[c + 1];
                    let v1 = a1 * s[c] + a2 * v3;
                    let v2 = s[c + 1] + a2 * s[c] + a3 * v3;
                    s[c] = 2.0 * v1 - s[c];
                    s[c + 1] = 2.0 * v2 - s[c + 1];
                    let y = match kind {
                        FilterType::Lp12 => v2,
                        FilterType::Bp => v1 * k,
                        FilterType::Hp12 => x0 - k * v1 - v2,
                        _ => x0 - k * v1,
                    };
                    if c == 0 {
                        self.out_l = y;
                    } else {
                        self.out_r = y;
                    }
                }
            }
        }
    }
}

struct Osc {
    ph: [f64; UNI_MAX],
    inc: [f64; UNI_MAX],
    gl: [f64; UNI_MAX],
    gr: [f64; UNI_MAX],
    n: usize,
    table: usize,
    f0: usize,
    lvl: usize,
    ff: f64,
    size: usize,
    last: [f64; 7],
    last_table: usize,
}

impl Osc {
    fn new() -> Self {
        Osc {
            ph: [0.0; UNI_MAX],
            inc: [0.0; UNI_MAX],
            gl: [0.0; UNI_MAX],
            gr: [0.0; UNI_MAX],
            n: 1,
            table: 0,
            f0: 0,
            lvl: 0,
            ff: 0.0,
            size: 1,
            last: [f64::NAN; 7],
            last_table: usize::MAX,
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn setup(&mut self, o: &KOsc, table: usize, freq: f64, pos: f64, detune: f64, level: f64, pan: f64, sr: f64) {
        let c = &mut self.last;
        if c[0] == freq && c[1] == pos && c[2] == detune && c[3] == level && c[4] == pan && c[5] == o.uni as f64 && c[6] == o.spread && self.last_table == table
        {
            return;
        }
        *c = [freq, pos, detune, level, pan, o.uni as f64, o.spread];
        self.last_table = table;
        let n = o.uni;
        self.n = n;
        let cents = detune.powf(1.5) * 55.0;
        let norm = level / (n as f64).sqrt();
        let mut fmax = freq;
        for u in 0..n {
            let off = if n > 1 { (u as f64 / (n - 1) as f64) * 2.0 - 1.0 } else { 0.0 };
            let f = freq * 2f64.powf((off * cents) / 1200.0);
            if f > fmax {
                fmax = f;
            }
            self.inc[u] = f / sr;
            let side = if u % 2 == 1 { -1.0 } else { 1.0 };
            let p = (pan + off * o.spread * side).clamp(-1.0, 1.0);
            let a = ((p + 1.0) * PI) / 4.0;
            self.gl[u] = a.cos() * norm;
            self.gr[u] = a.sin() * norm;
        }
        self.lvl = level_for(fmax, sr);
        let k = pos.clamp(0.0, 1.0) * (FRAMES - 1) as f64;
        let f0 = (k.floor() as usize).min(FRAMES - 2);
        self.ff = k - f0 as f64;
        self.f0 = f0;
        self.table = table;
        self.size = level_size_of(table, f0, self.lvl);
    }
}

fn level_size_of(table: usize, f0: usize, lvl: usize) -> usize {
    tables()[table][f0][lvl].len() - 1
}

struct Voice {
    active: bool,
    gated: bool,
    note: i32,
    age: u64,
    vel: f64,
    rand: f64,
    pitch: f64,
    target: f64,
    glide_left: f64,
    kill: f64,
    n: usize,
    env1: Env,
    env2: Env,
    env3: Env,
    lfo_ph: [f64; 3],
    lfo_seed: f64,
    osc: [Osc; 2],
    f1: Filter,
    f2: Filter,
    acc: [f64; ND],
    src: [f64; 12],
    sub_ph: f64,
    noise_lp: f64,
    rnd: u32,
    gain: f64,
    pan_l: f64,
    pan_r: f64,
    fm_amt: f64,
    sub_lvl: f64,
    noise_lvl: f64,
    sub_inc: f64,
    bl: [f64; BLOCK],
    br: [f64; BLOCK],
    bm: [f64; BLOCK],
    f_on1: bool,
    f_on2: bool,
}

/// Was eine Stimme von der Engine braucht (geteilt, nur gelesen)
struct Ctx<'a> {
    p: &'a KolossParams,
    sr: f64,
    time: u64,
    bpm: f64,
    slots: &'a [(usize, usize, f64)],
    lfo_used: [bool; 3],
    out_gain: f64,
}

fn lfo_hz(l: &KLfo, bpm: f64) -> f64 {
    let beats = if l.sync > 0 { SYNC_BEATS[l.sync] } else { 0.0 };
    if beats > 0.0 {
        bpm / 60.0 / beats
    } else {
        l.rate
    }
}

impl Voice {
    fn new() -> Self {
        Voice {
            active: false,
            gated: false,
            note: -1,
            age: 0,
            vel: 1.0,
            rand: 0.0,
            pitch: 60.0,
            target: 60.0,
            glide_left: 0.0,
            kill: 0.0,
            n: 0,
            env1: Env::default(),
            env2: Env::default(),
            env3: Env::default(),
            lfo_ph: [0.0; 3],
            lfo_seed: 0.0,
            osc: [Osc::new(), Osc::new()],
            f1: Filter::new(),
            f2: Filter::new(),
            acc: [0.0; ND],
            src: [0.0; 12],
            sub_ph: 0.0,
            noise_lp: 0.0,
            rnd: 1,
            gain: 0.0,
            pan_l: 1.0,
            pan_r: 1.0,
            fm_amt: 0.0,
            sub_lvl: 0.0,
            noise_lvl: 0.0,
            sub_inc: 0.0,
            bl: [0.0; BLOCK],
            br: [0.0; BLOCK],
            bm: [0.0; BLOCK],
            f_on1: false,
            f_on2: false,
        }
    }

    fn random(&mut self) -> f64 {
        let mut r = self.rnd;
        r ^= r << 13;
        r ^= r >> 17;
        r ^= r << 5;
        self.rnd = r;
        r as f64 / 4294967296.0
    }

    fn is_killed(&self) -> bool {
        self.kill > 0.0
    }

    #[allow(clippy::needless_range_loop)]
    fn start(&mut self, p: u8, vel: f64, seed: u64, c: &Ctx) {
        let k = c.p;
        let sr = c.sr;
        let was_active = self.active;
        self.active = true;
        self.gated = true;
        self.note = p as i32;
        self.vel = vel;
        self.age = seed;
        self.kill = 0.0;
        let r = ((seed as u128 * 2654435761) % 4294967296) as u32;
        self.rnd = if r == 0 { 1 } else { r };
        self.rand = self.random();
        self.target = p as f64;
        self.pitch = p as f64;
        self.glide_left = 0.0;
        self.env1.set(&k.env1, sr);
        self.env2.set(&k.env2, sr);
        self.env3.set(&k.env3, sr);
        if !was_active {
            self.env1.v = 0.0;
            self.env2.v = 0.0;
            self.env3.v = 0.0;
            self.f1.reset();
            self.f2.reset();
            self.n = 0;
            for (i, o) in [&k.a, &k.b].into_iter().enumerate() {
                for u in 0..UNI_MAX {
                    let ph = if o.rnd { self.random() } else { (u as f64 * 0.37) % 1.0 };
                    self.osc[i].ph[u] = ph;
                }
                self.osc[i].last[0] = f64::NAN;
            }
            self.sub_ph = 0.0;
        }
        self.env1.gate();
        self.env2.gate();
        self.env3.gate();
        self.lfo_seed = (seed as u32).wrapping_mul(7919) as i32 as f64;
        let lfos = [&k.lfo1, &k.lfo2, &k.lfo3];
        for i in 0..3 {
            self.lfo_ph[i] = if lfos[i].retrig { 0.0 } else { (c.time as f64 / sr) * lfo_hz(lfos[i], c.bpm) };
        }
    }

    fn glide_to(&mut self, p: f64, seconds: f64, sr: f64) {
        self.target = p;
        self.glide_left = (seconds * sr).max(1.0);
    }

    fn release(&mut self) {
        self.gated = false;
        self.note = -1;
        self.env1.release();
        self.env2.release();
        self.env3.release();
    }

    fn steal(&mut self) {
        self.gated = false;
        self.note = -1;
        self.kill = 1.0;
    }

    fn render(&mut self, l: &mut [f32], r: &mut [f32], from: usize, to: usize, c: &Ctx) {
        let mut b = from;
        while b < to {
            let end = to.min(b + BLOCK);
            let len = end - b;
            self.control(len, c);
            if !self.active {
                return;
            }
            self.audio(l, r, b, end, c);
            if !self.active {
                return;
            }
            self.n += len;
            b += BLOCK;
        }
    }

    #[allow(clippy::needless_range_loop)]
    fn control(&mut self, len: usize, c: &Ctx) {
        let k = c.p;
        let sr = c.sr;
        if self.glide_left > 0.0 {
            let step = (len as f64 / self.glide_left).min(1.0);
            self.pitch += (self.target - self.pitch) * step;
            self.glide_left -= len as f64;
        } else {
            self.pitch = self.target;
        }
        let t = self.n as f64 / sr;
        self.src[0] = self.env2.v;
        self.src[1] = self.env3.v;
        let lfos = [&k.lfo1, &k.lfo2, &k.lfo3];
        self.acc = [0.0; ND];
        for i in 0..3 {
            if !c.lfo_used[i] {
                continue;
            }
            let l = lfos[i];
            let fade = if l.fade > 0.0 { (t / l.fade).min(1.0) } else { 1.0 };
            self.src[2 + i] = lfo_shape(l.shape, self.lfo_ph[i], self.lfo_seed + (i * 1013) as f64) * fade;
        }
        self.src[5] = self.vel;
        self.src[6] = self.target / 60.0 - 1.0;
        self.src[7] = self.rand;
        for i in 0..4 {
            self.src[8 + i] = k.macros[i];
        }
        for &(s, d, amt) in c.slots {
            self.acc[d] += amt * self.src[s];
        }
        let acc = self.acc;
        let a = |d: ModDest| acc[d as usize];
        for i in 0..3 {
            if !c.lfo_used[i] {
                continue;
            }
            let rate_mod = match i {
                0 => a(ModDest::Lfo1Rate),
                1 => a(ModDest::Lfo2Rate),
                _ => 0.0,
            };
            let m = if rate_mod != 0.0 { 4f64.powf(rate_mod) } else { 1.0 };
            self.lfo_ph[i] += (lfo_hz(lfos[i], c.bpm) * m * len as f64) / sr;
        }
        let pitch = self.pitch + a(ModDest::Pitch) * 24.0;
        let (oa, ob) = (&k.a, &k.b);
        if oa.on {
            let f = mtof(pitch + oa.oct * 12.0 + oa.semi + oa.fine / 100.0 + a(ModDest::APitch) * 24.0);
            self.osc[0].setup(
                oa,
                oa.table,
                f,
                oa.pos + a(ModDest::APos),
                clamp01(oa.detune + a(ModDest::ADetune)),
                clamp01(oa.level + a(ModDest::ALevel)),
                oa.pan,
                sr,
            );
        }
        if ob.on {
            let f = mtof(pitch + ob.oct * 12.0 + ob.semi + ob.fine / 100.0 + a(ModDest::BPitch) * 24.0);
            self.osc[1].setup(
                ob,
                ob.table,
                f,
                ob.pos + a(ModDest::BPos),
                clamp01(ob.detune + a(ModDest::BDetune)),
                clamp01(ob.level + a(ModDest::BLevel)),
                ob.pan,
                sr,
            );
        }
        self.fm_amt = if k.fm_mode == FmMode::Off || !oa.on || !ob.on {
            0.0
        } else {
            clamp01(k.fm + a(ModDest::Fm))
        };
        self.sub_lvl = if k.sub.on { clamp01(k.sub.level + a(ModDest::Sub)) } else { 0.0 };
        self.sub_inc = mtof(pitch + k.sub.oct * 12.0) / sr;
        self.noise_lvl = if k.noise.on { clamp01(k.noise.level + a(ModDest::Noise)) } else { 0.0 };
        let key_oct = (pitch - 60.0) / 12.0;
        self.f_on1 = k.f1.on;
        self.f_on2 = k.f2.on;
        let env2 = self.env2.v;
        if k.f1.on {
            setup_filter(
                &mut self.f1,
                &k.f1,
                env2,
                key_oct,
                a(ModDest::F1Cut),
                a(ModDest::F1Reso),
                a(ModDest::F1Drive),
                sr,
            );
        }
        if k.f2.on {
            setup_filter(&mut self.f2, &k.f2, env2, key_oct, a(ModDest::F2Cut), a(ModDest::F2Reso), 0.0, sr);
        }
        let vel_gain = 1.0 - k.vel * (1.0 - self.vel);
        self.gain = 0.3 * vel_gain * (1.0 + a(ModDest::Amp)).max(0.0) * c.out_gain;
        let pan = a(ModDest::Pan).clamp(-1.0, 1.0);
        self.pan_l = if pan > 0.0 { 1.0 - pan } else { 1.0 };
        self.pan_r = if pan < 0.0 { 1.0 + pan } else { 1.0 };
    }

    fn audio(&mut self, l_out: &mut [f32], r_out: &mut [f32], from: usize, to: usize, c: &Ctx) {
        let k = c.p;
        let len = to - from;
        let tabs = tables();
        self.bl[..len].fill(0.0);
        self.br[..len].fill(0.0);
        let fm = self.fm_amt;
        let ring = k.fm_mode == FmMode::Ring;
        if k.b.on {
            let o = &mut self.osc[1];
            let t0 = &tabs[o.table][o.f0][o.lvl];
            let t1 = &tabs[o.table][o.f0 + 1][o.lvl];
            let (ff, size) = (o.ff, o.size as f64);
            if fm > 0.0 {
                self.bm[..len].fill(0.0);
            }
            for u in 0..o.n {
                let mut ph = o.ph[u];
                let (inc, gl, gr) = (o.inc[u], o.gl[u], o.gr[u]);
                for i in 0..len {
                    let x = ph * size;
                    let j = x as usize;
                    let fr = x - j as f64;
                    let s0 = t0[j] as f64 + (t0[j + 1] as f64 - t0[j] as f64) * fr;
                    let s = s0 + (t1[j] as f64 + (t1[j + 1] as f64 - t1[j] as f64) * fr - s0) * ff;
                    ph += inc;
                    if ph >= 1.0 {
                        ph -= 1.0;
                    }
                    if !ring {
                        self.bl[i] += s * gl;
                        self.br[i] += s * gr;
                    }
                    if fm > 0.0 {
                        self.bm[i] += s;
                    }
                }
                o.ph[u] = ph;
            }
            if fm > 0.0 {
                let nb = 1.0 / o.n as f64;
                for v in &mut self.bm[..len] {
                    *v *= nb;
                }
            }
        }
        if k.a.on {
            let o = &mut self.osc[0];
            let t0 = &tabs[o.table][o.f0][o.lvl];
            let t1 = &tabs[o.table][o.f0 + 1][o.lvl];
            let (ff, size) = (o.ff, o.size as f64);
            for u in 0..o.n {
                let mut ph = o.ph[u];
                let (inc, gl, gr) = (o.inc[u], o.gl[u], o.gr[u]);
                let d = fm * 0.5;
                for i in 0..len {
                    let rp = if fm > 0.0 && !ring {
                        let mut rp = ph + d * self.bm[i];
                        rp -= rp.floor();
                        rp
                    } else {
                        ph
                    };
                    let x = rp * size;
                    let j = x as usize;
                    let fr = x - j as f64;
                    let s0 = t0[j] as f64 + (t0[j + 1] as f64 - t0[j] as f64) * fr;
                    let mut s = s0 + (t1[j] as f64 + (t1[j + 1] as f64 - t1[j] as f64) * fr - s0) * ff;
                    if fm > 0.0 && ring {
                        s *= fm * self.bm[i] + 1.0 - fm;
                    }
                    ph += inc;
                    if ph >= 1.0 {
                        ph -= 1.0;
                    }
                    self.bl[i] += s * gl;
                    self.br[i] += s * gr;
                }
                o.ph[u] = ph;
            }
        }
        if self.sub_lvl > 0.0 {
            let g = self.sub_lvl * 0.7;
            let inc = self.sub_inc;
            let mut ph = self.sub_ph;
            for i in 0..len {
                let s = match k.sub.shape {
                    SubShape::Sine => (2.0 * PI * ph).sin(),
                    SubShape::Tri => 1.0 - 4.0 * (ph - 0.5).abs(),
                    SubShape::Square => {
                        if ph < 0.5 {
                            0.8
                        } else {
                            -0.8
                        }
                    }
                } * g;
                ph += inc;
                if ph >= 1.0 {
                    ph -= 1.0;
                }
                self.bl[i] += s;
                self.br[i] += s;
            }
            self.sub_ph = ph;
        }
        if self.noise_lvl > 0.0 {
            let nc = 0.02 + k.noise.color * k.noise.color * 0.98;
            let g = self.noise_lvl * (1.4 - k.noise.color * 0.6);
            let mut lp = self.noise_lp;
            for i in 0..len {
                lp += (self.random() * 2.0 - 1.0 - lp) * nc;
                self.bl[i] += lp * g;
                self.br[i] += lp * g;
            }
            self.noise_lp = lp;
        }
        let (serial, bal) = (k.serial, k.balance);
        let g_l = self.gain * self.pan_l;
        let g_r = self.gain * self.pan_r;
        let kill_step = 1.0 / (0.003 * c.sr);
        for i in 0..len {
            let (mut l, mut r) = (self.bl[i], self.br[i]);
            if self.f_on1 && self.f_on2 {
                if serial {
                    self.f1.run(l, r);
                    self.f2.run(self.f1.out_l, self.f1.out_r);
                    l = self.f2.out_l;
                    r = self.f2.out_r;
                } else {
                    self.f1.run(l, r);
                    self.f2.run(l, r);
                    l = self.f1.out_l * (1.0 - bal) + self.f2.out_l * bal;
                    r = self.f1.out_r * (1.0 - bal) + self.f2.out_r * bal;
                }
            } else if self.f_on1 {
                self.f1.run(l, r);
                l = self.f1.out_l;
                r = self.f1.out_r;
            } else if self.f_on2 {
                self.f2.run(l, r);
                l = self.f2.out_l;
                r = self.f2.out_r;
            }
            let mut a = self.env1.next();
            self.env2.next();
            self.env3.next();
            if self.kill > 0.0 {
                self.kill -= kill_step;
                a *= self.kill.max(0.0);
                if self.kill <= 0.0 {
                    self.active = false;
                    return;
                }
            }
            let o = from + i;
            l_out[o] = (l_out[o] as f64 + l * a * g_l) as f32;
            r_out[o] = (r_out[o] as f64 + r * a * g_r) as f32;
            if self.env1.stage == 0 {
                self.active = false;
                return;
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn setup_filter(f: &mut Filter, s: &KFilter, env2: f64, key_oct: f64, cut_mod: f64, reso_mod: f64, drive_mod: f64, sr: f64) {
    let oct = s.env * env2 + s.key * key_oct + cut_mod * 6.0;
    let fc = (s.cutoff * 2f64.powf(oct)).max(20.0).min(sr * 0.45);
    f.setup(s.kind, fc, s.reso + reso_mod, clamp01(drive_mod + s.drive), sr);
}

#[derive(Clone, Copy)]
struct Held {
    p: u8,
    v: f64,
    order: u64,
}

const HELD_MAX: usize = 128;

pub struct KolossEngine {
    p: Box<KolossParams>,
    voices: Vec<Voice>,
    slots: Vec<(usize, usize, f64)>,
    lfo_used: [bool; 3],
    time: u64,
    out_gain: f64,
    pub poly_cap: usize,
    fx_left: f64,
    fx: FxChain,
    fx_mods: FxMods,
    seed: u64,
    held: Vec<Held>,
    order: u64,
    arp_next: f64,
    arp_step: u64,
    arp_playing: Vec<(u8, f64)>,
    arp_run: bool,
    arp_rnd: u32,
    /// Arp-Notenliste (vorab angelegt)
    arp_notes: Vec<Held>,
    pub sr: f64,
    pub bpm: f64,
}

impl KolossEngine {
    /// Außerhalb des Audio-Threads bauen (legt Stimmen, Effekte und Tabellen an)
    pub fn new(p: Box<KolossParams>, sr: f64, bpm: f64) -> Self {
        let _ = tables();
        let mut e = KolossEngine {
            p,
            voices: (0..POLY_MAX + 4).map(|_| Voice::new()).collect(),
            slots: Vec::with_capacity(32),
            lfo_used: [false; 3],
            time: 0,
            out_gain: 1.0,
            poly_cap: POLY_MAX,
            fx_left: 0.0,
            fx: FxChain::new(sr),
            fx_mods: FxMods::default(),
            seed: 1,
            held: Vec::with_capacity(HELD_MAX),
            order: 0,
            arp_next: 0.0,
            arp_step: 0,
            arp_playing: Vec::with_capacity(HELD_MAX * 4),
            arp_run: false,
            arp_rnd: 12345,
            arp_notes: Vec::with_capacity(HELD_MAX * 4),
            sr,
            bpm,
        };
        e.compile();
        e
    }

    /// Neue Einstellungen; gibt die alten zurück (der Aufrufer entsorgt sie außerhalb des Audio-Threads)
    pub fn set_params(&mut self, p: Box<KolossParams>) -> Box<KolossParams> {
        let old = std::mem::replace(&mut self.p, p);
        self.compile();
        if !self.p.arp.on && self.arp_run {
            self.stop_arp();
        }
        old
    }

    fn compile(&mut self) {
        let p = &self.p;
        self.out_gain = 10f64.powf(p.level / 20.0);
        self.slots.clear();
        let mut g = FxMods::default();
        for m in &p.mods {
            if m.dst == ModDest::None || m.amt == 0.0 {
                continue;
            }
            let Some(si) = m.src.index() else { continue };
            match m.dst {
                ModDest::GDist | ModDest::GChorus | ModDest::GDelay | ModDest::GReverb => {
                    let Some(mi) = m.src.macro_index() else { continue };
                    let v = m.amt * p.macros[mi];
                    match m.dst {
                        ModDest::GDist => g.dist += v,
                        ModDest::GChorus => g.chorus += v,
                        ModDest::GDelay => g.delay += v,
                        _ => g.reverb += v,
                    }
                }
                d if self.slots.len() < self.slots.capacity() => self.slots.push((si, d as usize, m.amt)),
                _ => {}
            }
        }
        self.fx_mods = g;
        let used = |src: super::params::ModSource| p.mods.iter().any(|m| m.src == src && m.dst != ModDest::None && m.amt != 0.0);
        self.lfo_used = [
            used(super::params::ModSource::Lfo1),
            used(super::params::ModSource::Lfo2),
            used(super::params::ModSource::Lfo3),
        ];
    }

    /// Einstellungen mit einer anderen Engine tauschen (beim Übernehmen in einen neuen Mix)
    pub fn swap_params(&mut self, other: &mut KolossEngine) {
        std::mem::swap(&mut self.p, &mut other.p);
        std::mem::swap(&mut self.bpm, &mut other.bpm);
        self.compile();
        other.compile();
        if !self.p.arp.on && self.arp_run {
            self.stop_arp();
        }
    }

    pub fn busy(&self) -> bool {
        !self.held.is_empty() || !self.arp_playing.is_empty() || self.voices.iter().any(|v| v.active)
    }

    /// Stimmen oder Effekt-Ausklang: muss noch gerechnet werden
    pub fn sounding(&self) -> bool {
        self.busy() || self.fx_left > 0.0
    }

    pub fn note_on(&mut self, p: u8, vel: f64) {
        self.held.retain(|h| h.p != p);
        if self.held.len() < HELD_MAX {
            self.held.push(Held { p, v: vel, order: self.order });
        }
        self.order += 1;
        if self.p.arp.on {
            if !self.arp_run {
                self.arp_run = true;
                self.arp_step = 0;
                self.arp_next = self.time as f64;
            }
            return;
        }
        self.play(p, vel);
    }

    pub fn note_off(&mut self, p: u8) {
        self.held.retain(|h| h.p != p);
        if self.p.arp.on {
            if self.held.is_empty() {
                self.stop_arp();
            }
            return;
        }
        let sr = self.sr;
        if self.p.mono {
            let glide = self.p.glide;
            let back = self.held.last().copied();
            let Some(v) = self.voices.iter_mut().find(|x| x.active && x.gated) else {
                return;
            };
            if v.note != p as i32 {
                return;
            }
            match back {
                Some(b) => {
                    v.glide_to(b.p as f64, glide, sr);
                    v.note = b.p as i32;
                }
                None => v.release(),
            }
            return;
        }
        for v in &mut self.voices {
            if v.active && v.gated && v.note == p as i32 {
                v.release();
            }
        }
    }

    #[allow(dead_code)]
    pub fn slide(&mut self, p: u8, seconds: f64) {
        let sr = self.sr;
        for v in &mut self.voices {
            if v.active && v.gated {
                v.glide_to(p as f64, seconds, sr);
            }
        }
    }

    #[allow(dead_code)]
    pub fn all_off(&mut self) {
        self.held.clear();
        self.stop_arp();
        for v in &mut self.voices {
            if v.active {
                v.release();
            }
        }
    }

    fn stop_arp(&mut self) {
        self.arp_run = false;
        for i in 0..self.arp_playing.len() {
            let p = self.arp_playing[i].0;
            self.release_note(p);
        }
        self.arp_playing.clear();
    }

    fn release_note(&mut self, p: u8) {
        for v in &mut self.voices {
            if v.active && v.gated && v.note == p as i32 {
                v.release();
            }
        }
    }

    fn ctx(&self) -> Ctx<'_> {
        Ctx {
            p: &self.p,
            sr: self.sr,
            time: self.time,
            bpm: self.bpm,
            slots: &self.slots,
            lfo_used: self.lfo_used,
            out_gain: self.out_gain,
        }
    }

    fn play(&mut self, p: u8, vel: f64) {
        let seed = self.seed;
        if self.p.mono {
            let glide = self.p.glide;
            let sr = self.sr;
            let vi = self.voices.iter().position(|x| x.active && !x.is_killed());
            if let Some(i) = vi {
                if self.voices[i].gated {
                    let v = &mut self.voices[i];
                    v.glide_to(p as f64, glide, sr);
                    v.note = p as i32;
                    return;
                }
            }
            for (j, x) in self.voices.iter_mut().enumerate() {
                if x.active && Some(j) != vi {
                    x.steal();
                }
            }
            let i = vi.unwrap_or_else(|| self.free());
            self.seed += 1;
            let mut v = std::mem::replace(&mut self.voices[i], Voice::placeholder());
            v.start(p, vel, seed, &self.ctx());
            self.voices[i] = v;
            return;
        }
        for x in &mut self.voices {
            if x.active && x.gated && x.note == p as i32 {
                x.release();
            }
        }
        let live = self.voices.iter().filter(|x| x.active && !x.is_killed()).count();
        if live >= self.p.poly.min(self.poly_cap) {
            let any_rel = self.voices.iter().any(|x| x.active && !x.is_killed() && !x.gated);
            let mut old: Option<usize> = None;
            for (j, x) in self.voices.iter().enumerate() {
                if !(x.active && !x.is_killed()) || (any_rel && x.gated) {
                    continue;
                }
                if old.is_none_or(|o| x.age < self.voices[o].age) {
                    old = Some(j);
                }
            }
            if let Some(o) = old {
                self.voices[o].steal();
            }
        }
        let i = self.free();
        self.seed += 1;
        let mut v = std::mem::replace(&mut self.voices[i], Voice::placeholder());
        v.start(p, vel, seed, &self.ctx());
        self.voices[i] = v;
    }

    fn free(&mut self) -> usize {
        if let Some(i) = self.voices.iter().position(|x| !x.active) {
            return i;
        }
        let mut old = 0;
        for (j, x) in self.voices.iter().enumerate() {
            if x.age < self.voices[old].age {
                old = j;
            }
        }
        self.voices[old].active = false;
        old
    }

    fn arp_tick(&mut self) {
        let a = self.p.arp;
        let beats = SYNC_BEATS[a.rate];
        let beats = if beats > 0.0 { beats } else { 0.25 };
        let step = (beats * 60.0 * self.sr) / self.bpm;
        if !self.arp_playing.is_empty() {
            let now = self.time as f64;
            let mut i = 0;
            while i < self.arp_playing.len() {
                let (p, off) = self.arp_playing[i];
                if off <= now {
                    self.release_note(p);
                    self.arp_playing.remove(i);
                } else {
                    i += 1;
                }
            }
        }
        if !self.arp_run || self.held.is_empty() || (self.time as f64) < self.arp_next {
            return;
        }
        self.fill_arp_notes();
        let len = self.arp_notes.len().max(1);
        let i = self.arp_step as usize;
        let gate = step * a.gate;
        let now = self.time as f64;
        let play = |e: &mut Self, n: Held| {
            e.play(n.p, n.v);
            if e.arp_playing.len() < e.arp_playing.capacity() {
                e.arp_playing.push((n.p, now + gate));
            }
        };
        match a.mode {
            ArpMode::Chord => {
                for j in 0..self.arp_notes.len() {
                    let n = self.arp_notes[j];
                    play(self, n);
                }
            }
            mode => {
                let idx = match mode {
                    ArpMode::Random => {
                        self.arp_rnd = self.arp_rnd.wrapping_mul(1103515245).wrapping_add(12345);
                        (self.arp_rnd >> 8) as usize % len
                    }
                    ArpMode::Down => len - 1 - (i % len),
                    ArpMode::Updown => {
                        let cyc = (len * 2).saturating_sub(2).max(1);
                        let j = i % cyc;
                        if j < len {
                            j
                        } else {
                            cyc - j
                        }
                    }
                    _ => i % len,
                };
                if let Some(n) = self.arp_notes.get(idx).copied() {
                    play(self, n);
                }
            }
        }
        self.arp_step += 1;
        let sw = a.swing * step;
        self.arp_next += if self.arp_step % 2 == 1 { step + sw } else { step - sw };
        if self.arp_next <= self.time as f64 {
            self.arp_next = self.time as f64 + 1.0;
        }
    }

    fn fill_arp_notes(&mut self) {
        let a = self.p.arp;
        self.arp_notes.clear();
        // Sortieren ohne Speicher: gehaltene Tasten nach Tonhöhe bzw. Anschlagreihenfolge
        if a.mode == ArpMode::Order {
            self.held.sort_by_key(|h| h.order);
        } else {
            self.held.sort_by(|x, y| x.p.cmp(&y.p).then(x.order.cmp(&y.order)));
        }
        for o in 0..a.oct {
            for h in &self.held {
                let p = h.p as usize + o * 12;
                if p <= 127 && self.arp_notes.len() < self.arp_notes.capacity() {
                    self.arp_notes.push(Held { p: p as u8, ..*h });
                }
            }
        }
        // Gehaltene Tasten wieder in Anschlagreihenfolge (Mono-Rückgleiten braucht die letzte)
        self.held.sort_by_key(|h| h.order);
    }

    /// Stereo in l/r ab from bis to rechnen (überschreibt)
    pub fn render(&mut self, l: &mut [f32], r: &mut [f32], from: usize, to: usize) {
        l[from..to].fill(0.0);
        r[from..to].fill(0.0);
        let mut b = from;
        while b < to {
            let end = to.min(b + BLOCK);
            if self.p.arp.on || !self.arp_playing.is_empty() {
                self.arp_tick();
            }
            let ctx = Ctx {
                p: &self.p,
                sr: self.sr,
                time: self.time,
                bpm: self.bpm,
                slots: &self.slots,
                lfo_used: self.lfo_used,
                out_gain: self.out_gain,
            };
            for v in self.voices.iter_mut() {
                if v.active {
                    v.render(l, r, b, end, &ctx);
                }
            }
            self.time += (end - b) as u64;
            b += BLOCK;
        }
        if self.busy() {
            self.fx_left = (self.tail() * self.sr).ceil() + self.sr * 0.05;
        } else {
            self.fx_left -= (to - from) as f64;
        }
        let bpm = self.bpm;
        let fx = self.p.fx;
        let m = self.fx_mods;
        self.fx.process(l, r, from, to, &fx, bpm, &m);
    }

    pub fn tail(&self) -> f64 {
        fx_tail(&self.p.fx, self.bpm)
    }
}

impl Voice {
    /// Kurzer Platzhalter beim Starten einer Stimme (vermeidet doppelte Ausleihe der Engine).
    /// Voice ist groß, aber ohne Heap: das Vertauschen legt keinen Speicher an.
    fn placeholder() -> Self {
        Voice::new()
    }
}

#[cfg(test)]
/// Note für das Offline-Rechnen (Ticks wie in den MIDI-Clips)
#[derive(serde::Deserialize, Clone, Copy, Debug)]
pub struct KNote {
    pub p: u8,
    pub t: f64,
    pub d: f64,
    pub v: f64,
    #[serde(default)]
    pub s: Option<u8>,
    #[serde(default)]
    pub m: Option<u8>,
}

#[cfg(test)]
/// Noten zu Stereo-Audio wie renderKoloss in engine.ts (für den Abgleich mit dem Browser)
pub fn render_koloss(notes: &[KNote], p: &KolossParams, bpm: f64, sr: f64) -> (Vec<f32>, Vec<f32>) {
    const PPQ: f64 = 960.0;
    let sec = |t: f64| (t / PPQ) * (60.0 / bpm);
    let rnd = |x: f64| (x + 0.5).floor() as i64;
    // (Zeit, Art 0 aus/1 an/2 Slide, Ton, Anschlag, Dauer)
    let mut ev: Vec<(i64, u8, u8, f64, f64)> = vec![];
    for n in notes {
        if n.m.unwrap_or(0) != 0 {
            continue;
        }
        let at = rnd(sec(n.t) * sr);
        if n.s.unwrap_or(0) != 0 {
            ev.push((at, 2, n.p, 0.0, sec(n.d).max(0.005)));
        } else {
            ev.push((at, 1, n.p, n.v / 127.0, 0.0));
            ev.push(((at + 1).max(rnd(sec(n.t + n.d) * sr)), 0, n.p, 0.0, 0.0));
        }
    }
    ev.sort_by_key(|e| (e.0, e.1));
    let mut eng = KolossEngine::new(Box::new(p.clone()), sr, bpm);
    let last_at = ev.last().map(|e| e.0).unwrap_or(0) as usize;
    let fx_tail_n = (eng.tail() * sr).ceil() as usize;
    let mut l: Vec<f32> = vec![];
    let mut r: Vec<f32> = vec![];
    let mut pos = 0usize;
    let grow = |l: &mut Vec<f32>, r: &mut Vec<f32>, n: usize| {
        if l.len() < n {
            l.resize(n, 0.0);
            r.resize(n, 0.0);
        }
    };
    for (at, kind, pitch, v, dur) in ev {
        let at = at.max(0) as usize;
        if at > pos {
            grow(&mut l, &mut r, at);
            eng.render(&mut l, &mut r, pos, at);
            pos = at;
        }
        match kind {
            1 => eng.note_on(pitch, v),
            0 => eng.note_off(pitch),
            _ => eng.slide(pitch, dur),
        }
    }
    let limit = last_at + (14.0 * sr) as usize;
    let chunk = 2048;
    while eng.busy() && pos < limit {
        grow(&mut l, &mut r, pos + chunk);
        eng.render(&mut l, &mut r, pos, pos + chunk);
        pos += chunk;
    }
    let end = limit.min(pos + fx_tail_n);
    while pos < end {
        let n = chunk.min(end - pos);
        grow(&mut l, &mut r, pos + n);
        eng.render(&mut l, &mut r, pos, pos + n);
        pos += n;
    }
    let mut last = pos;
    while last > last_at && l[last - 1].abs() < 1e-5 && r[last - 1].abs() < 1e-5 {
        last -= 1;
    }
    l.truncate(last);
    r.truncate(last);
    (l, r)
}
