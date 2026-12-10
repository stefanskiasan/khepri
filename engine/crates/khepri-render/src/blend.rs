//! Temporal supersampling for motion blur.
//!
//! N sub-frames across the shutter interval are averaged in *linear light*
//! with premultiplied alpha — averaging sRGB values directly would darken
//! and muddy bright moving edges.

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Rgba {
    pub width: u32,
    pub height: u32,
    pub data: Vec<u8>,
}

/// Decodes a PNG into 8-bit RGBA.
///
/// # Errors
/// Invalid or unsupported PNG data.
pub fn decode_png(bytes: &[u8]) -> Result<Rgba, String> {
    let mut decoder = png::Decoder::new(std::io::Cursor::new(bytes));
    decoder.set_transformations(png::Transformations::EXPAND | png::Transformations::STRIP_16);
    let mut reader = decoder.read_info().map_err(|e| e.to_string())?;
    let mut buf = vec![0; reader.output_buffer_size().ok_or("PNG too large")?];
    let info = reader.next_frame(&mut buf).map_err(|e| e.to_string())?;
    buf.truncate(info.buffer_size());
    let data = match info.color_type {
        png::ColorType::Rgba => buf,
        png::ColorType::Rgb => buf
            .chunks_exact(3)
            .flat_map(|p| [p[0], p[1], p[2], 255])
            .collect(),
        png::ColorType::GrayscaleAlpha => buf
            .chunks_exact(2)
            .flat_map(|p| [p[0], p[0], p[0], p[1]])
            .collect(),
        png::ColorType::Grayscale => buf.iter().flat_map(|&g| [g, g, g, 255]).collect(),
        png::ColorType::Indexed => return Err("indexed PNG was not expanded".into()),
    };
    Ok(Rgba {
        width: info.width,
        height: info.height,
        data,
    })
}

/// Encodes 8-bit RGBA as a PNG (fast compression).
///
/// # Errors
/// Encoder failures.
pub fn encode_png(img: &Rgba) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    {
        let mut enc = png::Encoder::new(&mut out, img.width, img.height);
        enc.set_color(png::ColorType::Rgba);
        enc.set_depth(png::BitDepth::Eight);
        enc.set_compression(png::Compression::Fast);
        let mut w = enc.write_header().map_err(|e| e.to_string())?;
        w.write_image_data(&img.data).map_err(|e| e.to_string())?;
    }
    Ok(out)
}

/// Encodes 16-bit little-endian RGBA (`rgba64le`) as a 16-bit PNG.
///
/// # Errors
/// Encoder failures.
pub fn encode_png16(width: u32, height: u32, le: &[u8]) -> Result<Vec<u8>, String> {
    // PNG stores 16-bit samples big-endian.
    let be: Vec<u8> = le.chunks_exact(2).flat_map(|s| [s[1], s[0]]).collect();
    let mut out = Vec::new();
    {
        let mut enc = png::Encoder::new(&mut out, width, height);
        enc.set_color(png::ColorType::Rgba);
        enc.set_depth(png::BitDepth::Sixteen);
        enc.set_compression(png::Compression::Fast);
        let mut w = enc.write_header().map_err(|e| e.to_string())?;
        w.write_image_data(&be).map_err(|e| e.to_string())?;
    }
    Ok(out)
}

fn srgb_to_linear(c: f32) -> f32 {
    if c <= 0.040_45 {
        c / 12.92
    } else {
        ((c + 0.055) / 1.055).powf(2.4)
    }
}

fn linear_to_srgb(l: f32) -> f32 {
    if l <= 0.003_130_8 {
        l * 12.92
    } else {
        1.055 * l.powf(1.0 / 2.4) - 0.055
    }
}

const OUT_LUT: usize = 4096;

/// Accumulates frames and produces their average in linear light.
pub struct Accumulator {
    width: u32,
    height: u32,
    /// Premultiplied linear R, G, B and alpha per pixel.
    sum: Vec<f32>,
    count: u32,
    to_linear: [f32; 256],
    to_srgb: Vec<u8>,
}

impl Accumulator {
    #[must_use]
    pub fn new(width: u32, height: u32) -> Self {
        let mut to_linear = [0.0; 256];
        for (i, v) in to_linear.iter_mut().enumerate() {
            *v = srgb_to_linear(f32::from(u8::try_from(i).unwrap_or(255)) / 255.0);
        }
        #[allow(
            clippy::cast_possible_truncation,
            clippy::cast_sign_loss,
            clippy::cast_precision_loss
        )]
        let to_srgb = (0..OUT_LUT)
            .map(|i| {
                (linear_to_srgb(i as f32 / (OUT_LUT - 1) as f32) * 255.0)
                    .round()
                    .clamp(0.0, 255.0) as u8
            })
            .collect();
        Self {
            width,
            height,
            sum: vec![0.0; width as usize * height as usize * 4],
            count: 0,
            to_linear,
            to_srgb,
        }
    }

    /// Adds one frame.
    ///
    /// # Errors
    /// If its size differs from the accumulator's.
    pub fn add(&mut self, img: &Rgba) -> Result<(), String> {
        if img.width != self.width || img.height != self.height {
            return Err(format!(
                "sub-frame is {}x{}, expected {}x{}",
                img.width, img.height, self.width, self.height
            ));
        }
        for (acc, px) in self.sum.chunks_exact_mut(4).zip(img.data.chunks_exact(4)) {
            let a = f32::from(px[3]) / 255.0;
            acc[0] += self.to_linear[px[0] as usize] * a;
            acc[1] += self.to_linear[px[1] as usize] * a;
            acc[2] += self.to_linear[px[2] as usize] * a;
            acc[3] += a;
        }
        self.count += 1;
        Ok(())
    }

    /// The averaged frame (un-premultiplied, back in sRGB).
    #[must_use]
    pub fn finish(&self) -> Rgba {
        #[allow(clippy::cast_precision_loss)]
        let n = self.count.max(1) as f32;
        let mut data = Vec::with_capacity(self.sum.len());
        #[allow(
            clippy::cast_possible_truncation,
            clippy::cast_sign_loss,
            clippy::cast_precision_loss
        )]
        for acc in self.sum.chunks_exact(4) {
            let alpha = acc[3] / n;
            if acc[3] <= 0.0 {
                data.extend([0, 0, 0, 0]);
                continue;
            }
            let lut = |v: f32| {
                let idx = ((v / acc[3]).clamp(0.0, 1.0) * (OUT_LUT - 1) as f32).round() as usize;
                self.to_srgb[idx]
            };
            data.extend([
                lut(acc[0]),
                lut(acc[1]),
                lut(acc[2]),
                (alpha * 255.0).round() as u8,
            ]);
        }
        Rgba {
            width: self.width,
            height: self.height,
            data,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn solid(r: u8, g: u8, b: u8, a: u8) -> Rgba {
        Rgba {
            width: 2,
            height: 1,
            data: vec![r, g, b, a, r, g, b, a],
        }
    }

    #[test]
    fn png_roundtrip() {
        let img = solid(10, 200, 30, 128);
        assert_eq!(decode_png(&encode_png(&img).unwrap()).unwrap(), img);
    }

    #[test]
    fn identical_frames_average_to_themselves() {
        let mut acc = Accumulator::new(2, 1);
        for _ in 0..8 {
            acc.add(&solid(37, 128, 250, 255)).unwrap();
        }
        assert_eq!(acc.finish(), solid(37, 128, 250, 255));
    }

    #[test]
    fn averages_in_linear_light_not_srgb() {
        let mut acc = Accumulator::new(2, 1);
        acc.add(&solid(0, 0, 0, 255)).unwrap();
        acc.add(&solid(255, 255, 255, 255)).unwrap();
        // 50% linear light is sRGB ~188, not the naive 128.
        let out = acc.finish();
        assert!((186..=190).contains(&out.data[0]), "{}", out.data[0]);
    }

    #[test]
    fn transparent_samples_do_not_darken_colors() {
        let mut acc = Accumulator::new(2, 1);
        acc.add(&solid(255, 0, 0, 255)).unwrap();
        acc.add(&solid(0, 0, 0, 0)).unwrap();
        let out = acc.finish();
        assert_eq!(&out.data[..4], &[255, 0, 0, 128]);
    }

    #[test]
    fn rejects_mismatched_sizes() {
        let mut acc = Accumulator::new(4, 4);
        assert!(acc.add(&solid(0, 0, 0, 0)).is_err());
    }
}
