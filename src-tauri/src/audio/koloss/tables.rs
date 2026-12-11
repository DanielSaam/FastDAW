//! Wavetables des KOLOSS (Spiegel von src/midi/koloss/tables.ts): dieselben Formeln, dieselbe
//! FFT, damit Browser und Desktop gleich klingen. Alle zehn Tabellen entstehen einmal beim
//! ersten Gebrauch (außerhalb des Audio-Threads, siehe `tables()`).

use std::f64::consts::PI;
use std::sync::OnceLock;

pub const FRAMES: usize = 17;
pub const LEVELS: usize = 10;
const TOP_H: usize = 512;
const N: usize = 2048;
const TAU: f64 = PI * 2.0;
pub const TABLE_COUNT: usize = 10;

/// frames[f][level]: ein Zyklus mit Zusatzpunkt am Ende
pub type Table = Vec<Vec<Vec<f32>>>;

fn lerp(a: f64, b: f64, t: f64) -> f64 {
    a + (b - a) * t
}

fn saw(x: f64) -> f64 {
    1.0 - 2.0 * x
}

fn additive(x: f64, max_h: usize, amp: impl Fn(f64) -> f64) -> f64 {
    let mut s = 0.0;
    for h in 1..=max_h {
        let a = amp(h as f64);
        if a != 0.0 {
            s += a * (TAU * h as f64 * x).sin();
        }
    }
    s
}

const VOWELS: [[f64; 3]; 5] = [
    [800.0, 1150.0, 2900.0],
    [400.0, 1600.0, 2700.0],
    [300.0, 2300.0, 3000.0],
    [450.0, 800.0, 2830.0],
    [325.0, 700.0, 2530.0],
];

fn wave(table: usize, x: f64, m: f64) -> f64 {
    match table {
        0 => {
            let s = (TAU * x).sin();
            let tri = 1.0 - 4.0 * (((x + 0.25) % 1.0) - 0.5).abs();
            let sq = if x < 0.5 { 1.0 } else { -1.0 };
            let pw = if x < 0.12 { 1.0 } else { -0.14 };
            let k = m * 4.0;
            if k < 1.0 {
                lerp(s, tri, k)
            } else if k < 2.0 {
                lerp(tri, saw(x), k - 1.0)
            } else if k < 3.0 {
                lerp(saw(x), sq, k - 2.0)
            } else {
                lerp(sq, pw * 1.6, k - 3.0)
            }
        }
        1 => {
            let n = 1.0 + m * 40.0;
            additive(x, 41, |h| {
                if h <= n {
                    let w = if h > n - 1.0 {
                        let f = n - n.floor();
                        if f != 0.0 {
                            f
                        } else {
                            1.0
                        }
                    } else {
                        1.0
                    };
                    w / h.sqrt()
                } else {
                    0.0
                }
            })
        }
        2 => {
            let w = 0.5 - m * 0.46;
            (if x < w { 1.0 } else { -1.0 }) + (2.0 * w - 1.0)
        }
        3 => {
            let k = m * (VOWELS.len() - 1) as f64;
            let i = (k.floor() as usize).min(VOWELS.len() - 2);
            let t = k - i as f64;
            let f: [f64; 3] = std::array::from_fn(|j| lerp(VOWELS[i][j], VOWELS[i + 1][j], t) / 110.0);
            additive(x, 48, |h| {
                let mut a = 0.0;
                for (j, fj) in f.iter().enumerate() {
                    let g = if j == 0 { 1.0 } else { 0.6 / j as f64 };
                    a += g / (1.0 + ((h - fj) / (0.6 + fj * 0.12)).powi(2));
                }
                a / h.sqrt()
            })
        }
        4 => {
            let bars = [1.0, 2.0, 3.0, 4.0, 6.0, 8.0, 10.0, 12.0, 16.0];
            let mut s = 0.0;
            for (i, h) in bars.iter().enumerate() {
                let on = (m * bars.len() as f64 - i as f64 + 1.0).clamp(0.0, 1.0);
                s += (if i == 0 { 1.0 } else { on * 0.7 }) * (TAU * h * x).sin();
            }
            s
        }
        5 => {
            let parts = [1.0, 3.0, 7.0, 12.0, 17.0, 23.0, 31.0];
            let mut s = 0.0;
            for (i, h) in parts.iter().enumerate() {
                let a = if i == 0 { 1.0 } else { (0.25 + m * 0.75) * 0.75f64.powi(i as i32) };
                s += a * (TAU * h * x + i as f64 * m * 2.0).sin();
            }
            s
        }
        6 => {
            let steps = lerp(32.0, 3.0, m).round();
            saw((x * steps).floor() / steps)
        }
        7 => {
            let r = 1.0 + m * 6.0;
            saw((x * r) % 1.0) * (1.0 - x * 0.3)
        }
        8 => ((TAU * x).sin() * (1.0 + m * 7.0)).sin(),
        _ => {
            let d = 0.5 - m * 0.47;
            let ph = if x < d { (x / d) * 0.5 } else { 0.5 + ((x - d) / (1.0 - d)) * 0.5 };
            (TAU * ph * (1.0 + m * 3.0)).cos() * (1.0 - x)
        }
    }
}

/// Komplexe FFT in place (Radix 2), wie fft() in tables.ts
fn fft(re: &mut [f64], im: &mut [f64], inverse: bool) {
    let n = re.len();
    let mut j = 0usize;
    for i in 1..n {
        let mut bit = n >> 1;
        while j & bit != 0 {
            j ^= bit;
            bit >>= 1;
        }
        j ^= bit;
        if i < j {
            re.swap(i, j);
            im.swap(i, j);
        }
    }
    let mut len = 2;
    while len <= n {
        let ang = (if inverse { 2.0 } else { -2.0 }) * PI / len as f64;
        let (wr, wi) = (ang.cos(), ang.sin());
        let mut i = 0;
        while i < n {
            let (mut cr, mut ci) = (1.0, 0.0);
            for k in 0..len / 2 {
                let a = i + k;
                let b = a + len / 2;
                let xr = re[b] * cr - im[b] * ci;
                let xi = re[b] * ci + im[b] * cr;
                re[b] = re[a] - xr;
                im[b] = im[a] - xi;
                re[a] += xr;
                im[a] += xi;
                let t = cr * wr - ci * wi;
                ci = cr * wi + ci * wr;
                cr = t;
            }
            i += len;
        }
        len <<= 1;
    }
}

pub fn level_size(l: usize) -> usize {
    ((TOP_H >> l) * 8).clamp(256, N)
}

fn build(index: usize) -> Table {
    let mut t = Vec::with_capacity(FRAMES);
    let mut re = vec![0.0; N];
    let mut im = vec![0.0; N];
    for f in 0..FRAMES {
        let m = f as f64 / (FRAMES - 1) as f64;
        for k in 0..N {
            re[k] = wave(index, k as f64 / N as f64, m);
            im[k] = 0.0;
        }
        fft(&mut re, &mut im, false);
        let mut levels = Vec::with_capacity(LEVELS);
        let mut norm = 0.0;
        for l in 0..LEVELS {
            let size = level_size(l);
            let hmax = (TOP_H >> l).min(size / 2 - 1);
            let mut r = vec![0.0; size];
            let mut q = vec![0.0; size];
            for h in 1..=hmax {
                r[h] = re[h];
                q[h] = im[h];
                r[size - h] = re[h];
                q[size - h] = -im[h];
            }
            fft(&mut r, &mut q, true);
            if l == 0 {
                let peak = r.iter().fold(0f64, |m, v| m.max(v.abs()));
                norm = if peak > 1e-9 { 1.0 / peak } else { 0.0 };
            }
            let mut out = vec![0f32; size + 1];
            for k in 0..size {
                out[k] = (r[k] * norm) as f32;
            }
            out[size] = out[0];
            levels.push(out);
        }
        t.push(levels);
    }
    t
}

static TABLES: OnceLock<Vec<Table>> = OnceLock::new();

/// Alle Tabellen (beim ersten Aufruf erzeugt, danach nur gelesen)
pub fn tables() -> &'static [Table] {
    TABLES.get_or_init(|| (0..TABLE_COUNT).map(build).collect())
}

/// Stufe für eine Grundfrequenz (levelFor in tables.ts)
pub fn level_for(freq: f64, sr: f64) -> usize {
    let max_h = (sr * 0.47) / freq.max(1.0);
    if max_h >= TOP_H as f64 {
        return 0;
    }
    let l = (TOP_H as f64 / max_h.max(1.0)).log2().ceil();
    (l.max(0.0) as usize).min(LEVELS - 1)
}
