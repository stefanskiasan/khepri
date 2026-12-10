//! Color processing on raw frames: 3D LUTs (`.cube`) and HDR delivery.
//!
//! Everything here is plain arithmetic in Rust on captured 8-bit sRGB
//! frames, so it is deterministic and never puts a user path or value into
//! an FFmpeg filtergraph. The output is 16-bit RGBA (`rgba64le`) for FFmpeg.
//!
//! Order: `capture (sRGB) → LUT (sRGB in, sRGB out) → [HDR transform]`.
//!
//! HDR here is honest *SDR-in-HDR* delivery (ITU-R BT.2408): the browser only
//! draws 8-bit sRGB, so the frame is linearized, converted from BT.709 to
//! BT.2020 primaries and encoded with PQ (SDR reference white at 203 cd/m²)
//! or HLG (reference white at 75 % signal via the inverse BT.2100 OOTF for a
//! 1000 cd/m² display). Nothing is brighter than reference white.

use crate::blend::Rgba;
use khepri_encode::Hdr;
use sha2::{Digest, Sha256};
use std::fmt;
use std::path::Path;
use std::sync::Arc;

/// Largest accepted `LUT_3D_SIZE` (65 is the common maximum of grading tools).
pub const MAX_LUT_SIZE: usize = 65;
/// Largest accepted `.cube` file (a 65³ LUT is ~10 MB of text).
pub const MAX_LUT_BYTES: u64 = 32 * 1024 * 1024;

/// A validated 3D LUT. Input and output are display-referred (sRGB) values.
#[derive(Clone, PartialEq)]
pub struct Lut {
    size: usize,
    domain_min: [f32; 3],
    domain_max: [f32; 3],
    /// `size³` RGB entries, red varying fastest (as in the file).
    table: Vec<[f32; 3]>,
    /// SHA-256 of the file contents (for the segment cache key).
    digest: [u8; 32],
}

impl fmt::Debug for Lut {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Lut")
            .field("size", &self.size)
            .field("domain_min", &self.domain_min)
            .field("domain_max", &self.domain_max)
            .field("digest", &self.digest_hex())
            .finish_non_exhaustive()
    }
}

fn parse_floats<const N: usize>(rest: &str, line: usize, what: &str) -> Result<[f32; N], String> {
    let mut out = [0.0f32; N];
    let mut it = rest.split_ascii_whitespace();
    for slot in &mut out {
        let tok = it
            .next()
            .ok_or_else(|| format!("line {line}: {what} needs {N} numbers"))?;
        let v: f32 = tok
            .parse()
            .map_err(|_| format!("line {line}: `{tok}` is not a number"))?;
        if !v.is_finite() {
            return Err(format!("line {line}: `{tok}` is not a finite number"));
        }
        *slot = v;
    }
    if it.next().is_some() {
        return Err(format!("line {line}: {what} takes exactly {N} numbers"));
    }
    Ok(out)
}

impl Lut {
    /// Reads and validates a `.cube` file (size-limited before reading).
    ///
    /// # Errors
    /// Unreadable, too large or malformed files.
    pub fn load(path: &Path) -> Result<Self, String> {
        use std::io::Read as _;
        let name = path.display();
        // Before opening: a FIFO or device would block or stream forever, and
        // Windows cannot open a directory. (The check after opening still counts.)
        if !std::fs::metadata(path).is_ok_and(|m| m.is_file()) {
            return Err(if path.exists() {
                format!("--lut {name}: not a file")
            } else {
                format!("--lut {name}: file not found")
            });
        }
        let file = std::fs::File::open(path).map_err(|e| format!("--lut {name}: {e}"))?;
        let meta = file.metadata().map_err(|e| format!("--lut {name}: {e}"))?;
        if !meta.is_file() {
            return Err(format!("--lut {name}: not a file"));
        }
        if meta.len() > MAX_LUT_BYTES {
            return Err(format!(
                "--lut {name}: file is larger than {} MiB",
                MAX_LUT_BYTES / 1024 / 1024
            ));
        }
        let mut bytes = Vec::new();
        file.take(MAX_LUT_BYTES + 1)
            .read_to_end(&mut bytes)
            .map_err(|e| format!("--lut {name}: {e}"))?;
        if bytes.len() as u64 > MAX_LUT_BYTES {
            return Err(format!("--lut {name}: file is too large"));
        }
        let text = std::str::from_utf8(&bytes)
            .map_err(|_| format!("--lut {name}: not a text (.cube) file"))?;
        Self::parse(text).map_err(|e| format!("--lut {name}: {e}"))
    }

    /// Parses Adobe/Resolve `.cube` text (3D LUTs only).
    ///
    /// Supported keywords: `TITLE`, `LUT_3D_SIZE`, `DOMAIN_MIN`, `DOMAIN_MAX`,
    /// `LUT_3D_INPUT_RANGE`. Anything else is refused rather than guessed.
    ///
    /// # Errors
    /// Malformed or unsupported content, with the line number.
    pub fn parse(text: &str) -> Result<Self, String> {
        if text.len() as u64 > MAX_LUT_BYTES {
            return Err("file is too large".into());
        }
        let mut size: Option<usize> = None;
        let mut domain_min = [0.0f32; 3];
        let mut domain_max = [1.0f32; 3];
        let mut table: Vec<[f32; 3]> = Vec::new();
        for (i, raw) in text.lines().enumerate() {
            let line = i + 1;
            let l = raw.trim();
            if l.is_empty() || l.starts_with('#') {
                continue;
            }
            let first = l.as_bytes()[0];
            let is_data = first.is_ascii_digit() || matches!(first, b'-' | b'+' | b'.');
            if is_data {
                let n = size.ok_or_else(|| format!("line {line}: data before LUT_3D_SIZE"))?;
                if table.len() == n * n * n {
                    return Err(format!("line {line}: more than {n}³ entries"));
                }
                table.push(parse_floats::<3>(l, line, "an entry")?);
                continue;
            }
            if !table.is_empty() {
                return Err(format!("line {line}: keyword after the table data"));
            }
            let (key, rest) = l.split_once(char::is_whitespace).unwrap_or((l, ""));
            match key {
                "TITLE" => {}
                "LUT_3D_SIZE" => {
                    if size.is_some() {
                        return Err(format!("line {line}: LUT_3D_SIZE given twice"));
                    }
                    let n: usize = rest
                        .trim()
                        .parse()
                        .map_err(|_| format!("line {line}: LUT_3D_SIZE needs an integer"))?;
                    if !(2..=MAX_LUT_SIZE).contains(&n) {
                        return Err(format!(
                            "line {line}: LUT_3D_SIZE must be 2-{MAX_LUT_SIZE}, got {n}"
                        ));
                    }
                    size = Some(n);
                    table.reserve_exact(n * n * n);
                }
                "DOMAIN_MIN" => domain_min = parse_floats::<3>(rest, line, "DOMAIN_MIN")?,
                "DOMAIN_MAX" => domain_max = parse_floats::<3>(rest, line, "DOMAIN_MAX")?,
                "LUT_3D_INPUT_RANGE" => {
                    let [lo, hi] = parse_floats::<2>(rest, line, "LUT_3D_INPUT_RANGE")?;
                    domain_min = [lo; 3];
                    domain_max = [hi; 3];
                }
                "LUT_1D_SIZE" | "LUT_1D_INPUT_RANGE" => {
                    return Err(format!(
                        "line {line}: 1D LUTs are not supported, use a 3D LUT (LUT_3D_SIZE)"
                    ));
                }
                other => {
                    let shown: String = other.chars().take(40).collect();
                    return Err(format!("line {line}: unsupported keyword `{shown}`"));
                }
            }
        }
        let n = size.ok_or("missing LUT_3D_SIZE")?;
        if table.len() != n * n * n {
            return Err(format!(
                "expected {} entries for LUT_3D_SIZE {n}, found {}",
                n * n * n,
                table.len()
            ));
        }
        for c in 0..3 {
            if domain_max[c] <= domain_min[c] {
                return Err("DOMAIN_MAX must be greater than DOMAIN_MIN".into());
            }
        }
        Ok(Self {
            size: n,
            domain_min,
            domain_max,
            table,
            digest: Sha256::digest(text.as_bytes()).into(),
        })
    }

    #[must_use]
    pub fn size(&self) -> usize {
        self.size
    }

    /// SHA-256 of the source text, hex.
    #[must_use]
    pub fn digest_hex(&self) -> String {
        use std::fmt::Write as _;
        self.digest.iter().fold(String::new(), |mut s, b| {
            let _ = write!(s, "{b:02x}");
            s
        })
    }

    /// Maps one color with tetrahedral interpolation; the result is clamped
    /// to [0, 1] (the output is SDR).
    #[must_use]
    #[allow(clippy::cast_precision_loss, clippy::many_single_char_names)]
    pub fn apply(&self, rgb: [f32; 3]) -> [f32; 3] {
        let n = self.size;
        let last = (n - 1) as f32;
        let mut idx = [0usize; 3];
        let mut frac = [0.0f32; 3];
        for c in 0..3 {
            let t = ((rgb[c] - self.domain_min[c]) / (self.domain_max[c] - self.domain_min[c]))
                .clamp(0.0, 1.0)
                * last;
            // In range [0, n-2] so that i+1 exists; t = last gives frac 1.
            #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
            let i = (t.floor() as usize).min(n - 2);
            idx[c] = i;
            frac[c] = t - i as f32;
        }
        let at = |dr: usize, dg: usize, db: usize| {
            self.table[((idx[2] + db) * n + idx[1] + dg) * n + idx[0] + dr]
        };
        let [r, g, b] = frac;
        let c000 = at(0, 0, 0);
        let c111 = at(1, 1, 1);
        // Tetrahedral: pick the tetrahedron containing the point by the
        // order of the fractional parts, walk c000 → … → c111 along it.
        let (w, p1, p2) = if r > g {
            if g > b {
                ([r, g, b], at(1, 0, 0), at(1, 1, 0))
            } else if r > b {
                ([r, b, g], at(1, 0, 0), at(1, 0, 1))
            } else {
                ([b, r, g], at(0, 0, 1), at(1, 0, 1))
            }
        } else if b > g {
            ([b, g, r], at(0, 0, 1), at(0, 1, 1))
        } else if b > r {
            ([g, b, r], at(0, 1, 0), at(0, 1, 1))
        } else {
            ([g, r, b], at(0, 1, 0), at(1, 1, 0))
        };
        let mut out = [0.0f32; 3];
        for c in 0..3 {
            let v = c000[c]
                + w[0] * (p1[c] - c000[c])
                + w[1] * (p2[c] - p1[c])
                + w[2] * (c111[c] - p2[c]);
            out[c] = v.clamp(0.0, 1.0);
        }
        out
    }
}

/// sRGB (IEC 61966-2-1) decoding to linear light.
#[must_use]
pub fn srgb_to_linear(e: f64) -> f64 {
    if e <= 0.040_45 {
        e / 12.92
    } else {
        ((e + 0.055) / 1.055).powf(2.4)
    }
}

/// SMPTE ST 2084 (PQ) inverse EOTF: `l` is luminance / 10000 cd/m².
#[must_use]
pub fn pq_encode(l: f64) -> f64 {
    const M1: f64 = 2610.0 / 16384.0;
    const M2: f64 = 2523.0 / 4096.0 * 128.0;
    const C1: f64 = 3424.0 / 4096.0;
    const C2: f64 = 2413.0 / 4096.0 * 32.0;
    const C3: f64 = 2392.0 / 4096.0 * 32.0;
    let y = l.clamp(0.0, 1.0).powf(M1);
    ((C1 + C2 * y) / (1.0 + C3 * y)).powf(M2)
}

/// ARIB STD-B67 / BT.2100 HLG OETF: `e` is normalized scene light.
#[must_use]
pub fn hlg_encode(e: f64) -> f64 {
    const A: f64 = 0.178_832_77;
    const B: f64 = 1.0 - 4.0 * A;
    let c = 0.5 - A * (4.0 * A).ln();
    let e = e.clamp(0.0, 1.0);
    if e <= 1.0 / 12.0 {
        (3.0 * e).sqrt()
    } else {
        A * (12.0 * e - B).ln() + c
    }
}

/// Linear BT.709 → linear BT.2020 primaries (both D65), from BT.2087.
pub const BT709_TO_BT2020: [[f32; 3]; 3] = [
    [0.627_403_9, 0.329_283_04, 0.043_313_066],
    [0.069_097_29, 0.919_540_4, 0.011_362_316],
    [0.016_391_44, 0.088_013_31, 0.895_595_25],
];

/// SDR reference white for HDR delivery (ITU-R BT.2408), cd/m².
pub const REFERENCE_WHITE_NITS: f64 = 203.0;
/// Nominal peak of the HLG reference display used for the inverse OOTF.
const HLG_DISPLAY_NITS: f64 = 1000.0;
/// HLG system gamma for a 1000 cd/m² display (BT.2100).
const HLG_GAMMA: f32 = 1.2;

/// A function on [0, 1] sampled on a uniform grid, evaluated by linear
/// interpolation (fast, and exact at grid points).
struct Table(Vec<f32>);

impl Table {
    const N: usize = 4096;

    #[allow(clippy::cast_precision_loss, clippy::cast_possible_truncation)]
    fn new(f: impl Fn(f64) -> f64) -> Self {
        Self(
            (0..=Self::N)
                .map(|i| f(i as f64 / Self::N as f64) as f32)
                .collect(),
        )
    }

    #[allow(
        clippy::cast_precision_loss,
        clippy::cast_possible_truncation,
        clippy::cast_sign_loss
    )]
    fn eval(&self, x: f32) -> f32 {
        let t = x.clamp(0.0, 1.0) * Self::N as f32;
        let i = (t as usize).min(Self::N - 1);
        let f = t - i as f32;
        self.0[i] + f * (self.0[i + 1] - self.0[i])
    }
}

/// The per-frame color transform of a render (shared by all workers).
pub struct ColorPipeline {
    lut: Option<Arc<Lut>>,
    hdr: Option<Hdr>,
    /// sRGB decoding, indexed by the encoded value.
    decode: Table,
    /// Transfer function, indexed by `v = L^(1/8)` (L = normalized linear
    /// light). The 8th root makes the steep PQ/HLG toe smooth enough for
    /// linear interpolation.
    encode: Table,
}

impl fmt::Debug for ColorPipeline {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ColorPipeline")
            .field("lut", &self.lut)
            .field("hdr", &self.hdr)
            .finish_non_exhaustive()
    }
}

impl ColorPipeline {
    /// `None` when there is nothing to do (frames then pass through as is).
    #[must_use]
    pub fn new(lut: Option<Arc<Lut>>, hdr: Option<Hdr>) -> Option<Self> {
        if lut.is_none() && hdr.is_none() {
            return None;
        }
        let encode = match hdr {
            Some(Hdr::Pq) => Table::new(|v| pq_encode(v.powi(8) * REFERENCE_WHITE_NITS / 10_000.0)),
            // HLG input is already scaled scene light (see `apply_hdr`).
            Some(Hdr::Hlg) => Table::new(|v| hlg_encode(v.powi(8))),
            None => Table(vec![0.0, 0.0]),
        };
        Some(Self {
            lut,
            hdr,
            decode: Table::new(srgb_to_linear),
            encode,
        })
    }

    #[must_use]
    pub fn hdr(&self) -> Option<Hdr> {
        self.hdr
    }

    /// Maps one sRGB color (0..1) to the output signal (0..1).
    #[must_use]
    pub fn map(&self, rgb: [f32; 3]) -> [f32; 3] {
        let rgb = match &self.lut {
            Some(lut) => lut.apply(rgb),
            None => rgb,
        };
        match self.hdr {
            None => rgb,
            Some(hdr) => self.apply_hdr(rgb, hdr),
        }
    }

    #[allow(clippy::cast_possible_truncation)]
    fn apply_hdr(&self, rgb: [f32; 3], hdr: Hdr) -> [f32; 3] {
        let lin = rgb.map(|e| self.decode.eval(e));
        let mut wide = [0.0f32; 3];
        for (row, out) in BT709_TO_BT2020.iter().zip(&mut wide) {
            *out = (row[0] * lin[0] + row[1] * lin[1] + row[2] * lin[2]).clamp(0.0, 1.0);
        }
        let light = match hdr {
            // PQ is absolute: the encode table scales 1.0 to 203 cd/m².
            Hdr::Pq => wide,
            // HLG is relative: display light (1.0 = 1000 cd/m²) back to
            // scene light with the inverse OOTF, which preserves hue.
            Hdr::Hlg => {
                let k = (REFERENCE_WHITE_NITS / HLG_DISPLAY_NITS) as f32;
                let fd = wide.map(|c| c * k);
                let yd = 0.2627 * fd[0] + 0.6780 * fd[1] + 0.0593 * fd[2];
                if yd > 0.0 {
                    let gain = yd.powf((1.0 - HLG_GAMMA) / HLG_GAMMA);
                    fd.map(|c| c * gain)
                } else {
                    [0.0; 3]
                }
            }
        };
        light.map(|l| self.encode.eval(l.clamp(0.0, 1.0).sqrt().sqrt().sqrt()))
    }

    /// Transforms an 8-bit RGBA frame into 16-bit little-endian RGBA
    /// (`rgba64le`). Alpha is kept (straight, scaled to 16 bits).
    #[must_use]
    #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
    pub fn apply(&self, img: &Rgba) -> Vec<u8> {
        let q = |v: f32| (v.clamp(0.0, 1.0) * 65535.0 + 0.5) as u16;
        let mut out = Vec::with_capacity(img.data.len() * 2);
        for px in img.data.chunks_exact(4) {
            let rgb = self.map([px[0], px[1], px[2]].map(|c| f32::from(c) / 255.0));
            for v in rgb {
                out.extend_from_slice(&q(v).to_le_bytes());
            }
            out.extend_from_slice(&(u16::from(px[3]) * 257).to_le_bytes());
        }
        out
    }
}

#[cfg(test)]
#[allow(clippy::cast_precision_loss, clippy::format_push_string)]
mod tests {
    use super::*;

    fn identity_cube(n: usize) -> String {
        let mut s = format!("TITLE \"identity\"\n# comment\nLUT_3D_SIZE {n}\n\n");
        let d = (n - 1) as f64;
        for b in 0..n {
            for g in 0..n {
                for r in 0..n {
                    s.push_str(&format!(
                        "{} {} {}\n",
                        r as f64 / d,
                        g as f64 / d,
                        b as f64 / d
                    ));
                }
            }
        }
        s
    }

    fn frame(pixels: &[[u8; 4]]) -> Rgba {
        Rgba {
            width: u32::try_from(pixels.len()).unwrap(),
            height: 1,
            data: pixels.concat(),
        }
    }

    fn u16s(bytes: &[u8]) -> Vec<u16> {
        bytes
            .chunks_exact(2)
            .map(|b| u16::from_le_bytes([b[0], b[1]]))
            .collect()
    }

    #[test]
    fn identity_lut_leaves_pixels_unchanged() {
        for n in [2, 17, 33] {
            let lut = Arc::new(Lut::parse(&identity_cube(n)).unwrap());
            let p = ColorPipeline::new(Some(lut), None).unwrap();
            let pixels: Vec<[u8; 4]> = (0..=255u8)
                .map(|v| [v, 255 - v, v / 3, v ^ 0x5a])
                .chain([[0, 0, 0, 0], [255, 255, 255, 255], [1, 128, 254, 7]])
                .collect();
            let out = u16s(&p.apply(&frame(&pixels)));
            let expect: Vec<u16> = pixels
                .concat()
                .iter()
                .map(|&c| u16::from(c) * 257)
                .collect();
            assert_eq!(out, expect, "size {n}");
        }
    }

    #[test]
    fn known_lut_transforms_known_colors() {
        // Size 2, output = (1 - r, g * 0.5, b): exact for tetrahedral.
        let mut s = String::from("LUT_3D_SIZE 2\n");
        for b in 0..2 {
            for g in 0..2 {
                for r in 0..2 {
                    s.push_str(&format!("{} {} {}\n", 1 - r, f64::from(g) * 0.5, b));
                }
            }
        }
        let lut = Lut::parse(&s).unwrap();
        let close = |a: [f32; 3], b: [f32; 3]| a.iter().zip(b).all(|(x, y)| (x - y).abs() < 1e-6);
        assert!(close(lut.apply([1.0, 0.0, 0.0]), [0.0, 0.0, 0.0]));
        assert!(close(lut.apply([0.25, 0.5, 0.75]), [0.75, 0.25, 0.75]));
        assert!(close(lut.apply([0.9, 0.2, 0.4]), [0.1, 0.1, 0.4]));
        // Out-of-domain input is clamped to the cube.
        assert!(close(lut.apply([-1.0, 2.0, 0.5]), [1.0, 0.5, 0.5]));
        // Through the pipeline: pure red → black, 16-bit.
        let p = ColorPipeline::new(Some(Arc::new(lut)), None).unwrap();
        assert_eq!(
            u16s(&p.apply(&frame(&[[255, 0, 0, 255], [0, 255, 255, 128]]))),
            vec![0, 0, 0, 65535, 65535, 32768, 65535, 128 * 257]
        );
    }

    #[test]
    fn non_cubic_lut_interpolates_between_nodes() {
        // Size 3 with a node moved: midpoint between nodes interpolates.
        let mut s = String::from("LUT_3D_SIZE 3\nDOMAIN_MIN 0 0 0\nDOMAIN_MAX 1 1 1\n");
        for b in 0..3 {
            for g in 0..3 {
                for r in 0..3 {
                    let (r, g, b) = (f64::from(r) / 2.0, f64::from(g) / 2.0, f64::from(b) / 2.0);
                    let r = if (r - 0.5).abs() < 1e-9 && g == 0.0 && b == 0.0 {
                        0.7
                    } else {
                        r
                    };
                    s.push_str(&format!("{r} {g} {b}\n"));
                }
            }
        }
        let lut = Lut::parse(&s).unwrap();
        assert!((lut.apply([0.5, 0.0, 0.0])[0] - 0.7).abs() < 1e-6);
        assert!((lut.apply([0.25, 0.0, 0.0])[0] - 0.35).abs() < 1e-6);
    }

    #[test]
    fn domain_keywords_rescale_input() {
        let s = "LUT_3D_INPUT_RANGE 0 2\nLUT_3D_SIZE 2\n0 0 0\n1 0 0\n0 1 0\n1 1 0\n0 0 1\n1 0 1\n0 1 1\n1 1 1\n";
        let lut = Lut::parse(s).unwrap();
        assert!((lut.apply([1.0, 0.5, 0.0])[0] - 0.5).abs() < 1e-6);
        assert!((lut.apply([1.0, 0.5, 0.0])[1] - 0.25).abs() < 1e-6);
    }

    #[test]
    fn malformed_luts_are_rejected() {
        let ok8 = "0 0 0\n1 0 0\n0 1 0\n1 1 0\n0 0 1\n1 0 1\n0 1 1\n1 1 1\n";
        let cases: Vec<(String, &str)> = vec![
            (String::new(), "missing LUT_3D_SIZE"),
            ("0 0 0\n".into(), "data before LUT_3D_SIZE"),
            ("LUT_3D_SIZE 1\n0 0 0\n".into(), "must be 2-65"),
            ("LUT_3D_SIZE 66\n".into(), "must be 2-65"),
            ("LUT_3D_SIZE 4294967296\n".into(), "must be 2-65"),
            ("LUT_3D_SIZE -3\n".into(), "needs an integer"),
            ("LUT_3D_SIZE two\n".into(), "needs an integer"),
            ("LUT_3D_SIZE 2\nLUT_3D_SIZE 2\n".into(), "twice"),
            ("LUT_3D_SIZE 2\n0 0 0\n".into(), "expected 8 entries"),
            (format!("LUT_3D_SIZE 2\n{ok8}0 0 0\n"), "more than 2³"),
            (
                format!("LUT_3D_SIZE 2\n{}", ok8.replacen("1 0 0", "1 0", 1)),
                "needs 3 numbers",
            ),
            (
                format!("LUT_3D_SIZE 2\n{}", ok8.replacen("1 0 0", "1 0 0 0", 1)),
                "exactly 3",
            ),
            (
                format!("LUT_3D_SIZE 2\n{}", ok8.replacen("1 0 0", "1 NaN 0", 1)),
                "not a finite",
            ),
            (
                format!("LUT_3D_SIZE 2\n{}", ok8.replacen("1 0 0", "1 inf 0", 1)),
                "not a finite",
            ),
            (
                format!("LUT_3D_SIZE 2\n{}", ok8.replacen("1 0 0", "1 1e99 0", 1)),
                "not a finite",
            ),
            (
                format!("LUT_3D_SIZE 2\n{}", ok8.replacen("1 0 0", "1 0x10 0", 1)),
                "not a number",
            ),
            (
                format!("LUT_3D_SIZE 2\n{}", ok8.replacen("1 0 0", "1 0 0;rm", 1)),
                "not a number",
            ),
            (
                format!("LUT_3D_SIZE 2\n0 0 0\nTITLE \"x\"\n{ok8}"),
                "keyword after",
            ),
            ("LUT_1D_SIZE 1024\n".into(), "1D LUTs are not supported"),
            ("LUT_IN_VIDEO_RANGE\n".into(), "unsupported keyword"),
            ("[Parsed_lut3d]\n".into(), "unsupported keyword"),
            (
                format!("DOMAIN_MIN 0 0 0\nDOMAIN_MAX 1 0 1\nLUT_3D_SIZE 2\n{ok8}"),
                "greater than",
            ),
            ("DOMAIN_MIN 0 0\n".into(), "needs 3 numbers"),
        ];
        for (text, want) in cases {
            let e = Lut::parse(&text).expect_err(&text);
            assert!(e.contains(want), "{text:?}: got `{e}`, want `{want}`");
        }
        // Valid with CRLF line endings and leading/trailing blanks.
        assert!(Lut::parse(&format!("LUT_3D_SIZE 2\r\n{}", ok8.replace('\n', "\r\n"))).is_ok());
    }

    #[test]
    fn load_refuses_missing_and_oversized_files() {
        let dir = std::env::temp_dir().join(format!("khepri-lut-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        assert!(Lut::load(&dir.join("missing.cube")).is_err());
        assert!(Lut::load(&dir).unwrap_err().contains("not a file"));
        let big = dir.join("big.cube");
        let f = std::fs::File::create(&big).unwrap();
        f.set_len(MAX_LUT_BYTES + 1).unwrap();
        assert!(Lut::load(&big).unwrap_err().contains("larger than"));
        let bin = dir.join("bin.cube");
        std::fs::write(&bin, [0xff, 0xfe, 0x00]).unwrap();
        assert!(Lut::load(&bin).unwrap_err().contains("not a text"));
        let good = dir.join("id.cube");
        std::fs::write(&good, identity_cube(5)).unwrap();
        let lut = Lut::load(&good).unwrap();
        assert_eq!((lut.size(), lut.digest_hex().len()), (5, 64));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn transfer_functions_match_reference_values() {
        // BT.2408: 203 cd/m² is 58 % PQ and 75 % HLG.
        assert!((pq_encode(0.0203) - 0.580_69).abs() < 1e-5);
        assert!((pq_encode(1.0) - 1.0).abs() < 1e-9);
        assert!(pq_encode(0.0) < 1e-6);
        assert!((pq_encode(0.01) - 0.508_08).abs() < 1e-5); // 100 cd/m²
        assert!((hlg_encode(1.0 / 12.0) - 0.5).abs() < 1e-9);
        assert!((hlg_encode(1.0) - 1.0).abs() < 1e-6);
        assert!((srgb_to_linear(0.5) - 0.214_041).abs() < 1e-6);
    }

    fn hdr_out(hdr: Hdr, rgb: [u8; 3]) -> [f64; 3] {
        let p = ColorPipeline::new(None, Some(hdr)).unwrap();
        let out = u16s(&p.apply(&frame(&[[rgb[0], rgb[1], rgb[2], 255]])));
        [0, 1, 2].map(|i| f64::from(out[i]) / 65535.0)
    }

    fn assert_close(got: [f64; 3], want: [f64; 3], what: &str) {
        for c in 0..3 {
            assert!(
                (got[c] - want[c]).abs() < 1e-4,
                "{what}: got {got:?}, want {want:?}"
            );
        }
    }

    #[test]
    fn pq_encodes_reference_white_and_primaries() {
        // Hand-computed: sRGB → linear → BT.2020 → × 203/10000 → PQ.
        assert_close(hdr_out(Hdr::Pq, [255, 255, 255]), [0.580_69; 3], "white");
        assert_close(
            hdr_out(Hdr::Pq, [255, 0, 0]),
            [0.532_55, 0.327_02, 0.220_07],
            "red",
        );
        assert_close(
            hdr_out(Hdr::Pq, [0, 255, 0]),
            [0.468_23, 0.571_94, 0.347_33],
            "green",
        );
        assert_close(
            hdr_out(Hdr::Pq, [0, 0, 255]),
            [0.289_65, 0.196_81, 0.569_19],
            "blue",
        );
        assert_close(hdr_out(Hdr::Pq, [0, 0, 0]), [0.0; 3], "black");
    }

    #[test]
    fn hlg_encodes_reference_white_and_primaries() {
        // Hand-computed: … → BT.2020 → × 203/1000 → inverse OOTF (γ 1.2) → HLG.
        assert_close(hdr_out(Hdr::Hlg, [255, 255, 255]), [0.749_88; 3], "white");
        assert_close(
            hdr_out(Hdr::Hlg, [255, 0, 0]),
            [0.708_54, 0.266_55, 0.129_82],
            "red",
        );
        assert_close(
            hdr_out(Hdr::Hlg, [0, 255, 0]),
            [0.524_81, 0.744_37, 0.271_91],
            "green",
        );
        assert_close(
            hdr_out(Hdr::Hlg, [0, 0, 255]),
            [0.230_92, 0.118_27, 0.813_35],
            "blue",
        );
        assert_close(hdr_out(Hdr::Hlg, [0, 0, 0]), [0.0; 3], "black");
    }

    #[test]
    fn interpolated_transfer_tables_track_the_exact_curves() {
        // Every 8-bit gray level through the tables vs. exact f64 math.
        for (hdr, exact) in [
            (
                Hdr::Pq,
                Box::new(|l: f64| pq_encode(l * REFERENCE_WHITE_NITS / 10_000.0))
                    as Box<dyn Fn(f64) -> f64>,
            ),
            (
                Hdr::Hlg,
                Box::new(|l: f64| {
                    let fd = l * REFERENCE_WHITE_NITS / HLG_DISPLAY_NITS;
                    hlg_encode(fd * fd.powf(-1.0 / 6.0))
                }),
            ),
        ] {
            for v in 1..=255u8 {
                let want = exact(srgb_to_linear(f64::from(v) / 255.0));
                let got = hdr_out(hdr, [v; 3]);
                assert!(
                    (got[0] - want).abs() < 6e-5,
                    "{hdr:?} gray {v}: {} vs {want}",
                    got[0]
                );
            }
        }
    }

    #[test]
    fn lut_then_hdr_and_no_op_pipeline() {
        assert!(ColorPipeline::new(None, None).is_none());
        let lut = Arc::new(Lut::parse(&identity_cube(9)).unwrap());
        let p = ColorPipeline::new(Some(lut), Some(Hdr::Pq)).unwrap();
        let out = u16s(&p.apply(&frame(&[[255, 255, 255, 255]])));
        assert!((f64::from(out[0]) / 65535.0 - 0.580_69).abs() < 1e-4);
        // Deterministic: same input, same bytes.
        let img = frame(&[[12, 200, 99, 255], [255, 1, 0, 3]]);
        assert_eq!(p.apply(&img), p.apply(&img));
    }
}
