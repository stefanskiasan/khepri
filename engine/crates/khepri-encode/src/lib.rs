//! Encoding backends. M1: an FFmpeg subprocess fed with lossless PNG frames.
//!
//! Hardening: FFmpeg only gets the `pipe` and `file` protocols, reads frames
//! from stdin and writes exactly one output file. Colors are converted with
//! the BT.709 matrix (not FFmpeg's BT.601 default) and tagged accordingly.
//! HDR deliveries get frames already PQ/HLG-encoded by the engine (16-bit
//! RGB), are converted with the BT.2020 matrix to 10-bit and tagged BT.2020.

pub mod media;
pub mod video;

use khepri_time::FrameRate;
use std::fmt;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::thread::JoinHandle;

#[derive(Debug)]
pub enum EncodeError {
    NotFound,
    Io(std::io::Error),
    Failed { status: String, stderr: String },
}

impl fmt::Display for EncodeError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::NotFound => f.write_str(
                "ffmpeg not found. Install it (macOS: `brew install ffmpeg`, Debian/Ubuntu: `apt install ffmpeg`) \
                 or set KHEPRI_FFMPEG to its path.",
            ),
            Self::Io(e) => write!(f, "encoder I/O error: {e}"),
            Self::Failed { status, stderr } => {
                write!(f, "ffmpeg failed ({status})")?;
                if !stderr.is_empty() {
                    write!(f, ":\n{stderr}")?;
                }
                Ok(())
            }
        }
    }
}

impl std::error::Error for EncodeError {}

impl From<std::io::Error> for EncodeError {
    fn from(e: std::io::Error) -> Self {
        Self::Io(e)
    }
}

/// Finds FFmpeg: `KHEPRI_FFMPEG`, then `PATH`.
#[must_use]
pub fn find_ffmpeg() -> Option<PathBuf> {
    if let Some(p) = std::env::var_os("KHEPRI_FFMPEG") {
        return Some(PathBuf::from(p));
    }
    let exe = if cfg!(windows) {
        "ffmpeg.exe"
    } else {
        "ffmpeg"
    };
    std::env::var_os("PATH").and_then(|paths| {
        std::env::split_paths(&paths)
            .map(|dir| dir.join(exe))
            .find(|p| p.is_file())
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Codec {
    /// H.264 in MP4, yuv420p, BT.709 — plays everywhere.
    H264,
    /// ProRes 4444 in MOV, 10-bit with alpha — for editing and compositing.
    ProRes4444,
    /// VP9 in WebM, with alpha — transparent video for the web.
    Vp9,
    /// Animated GIF with a per-video optimized palette.
    Gif,
}

impl Codec {
    /// Whether this format can carry a 10-bit BT.2020 HDR stream.
    #[must_use]
    pub fn supports_hdr(self) -> bool {
        !matches!(self, Self::Gif)
    }

    /// Parses a CLI name (`mp4`, `prores`, `webm`, `gif`).
    #[must_use]
    pub fn parse(name: &str) -> Option<Self> {
        match name.to_ascii_lowercase().as_str() {
            "mp4" | "h264" => Some(Self::H264),
            "mov" | "prores" | "prores4444" => Some(Self::ProRes4444),
            "webm" | "vp9" => Some(Self::Vp9),
            "gif" => Some(Self::Gif),
            _ => None,
        }
    }

    #[must_use]
    pub fn supports_alpha(self) -> bool {
        !matches!(self, Self::H264)
    }

    /// Audio codec for this container, if it carries audio.
    #[must_use]
    pub fn audio_codec(self) -> Option<&'static str> {
        match self {
            Self::H264 | Self::ProRes4444 => Some("aac"),
            Self::Vp9 => Some("libopus"),
            Self::Gif => None,
        }
    }

    #[must_use]
    pub fn extension(self) -> &'static str {
        match self {
            Self::H264 => "mp4",
            Self::ProRes4444 => "mov",
            Self::Vp9 => "webm",
            Self::Gif => "gif",
        }
    }
}

/// HDR transfer function of a delivery (frames are already encoded with it).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Hdr {
    /// SMPTE ST 2084 (HDR10-style), with static mastering metadata.
    Pq,
    /// ARIB STD-B67 hybrid log-gamma.
    Hlg,
}

impl Hdr {
    /// Parses a CLI name (`pq`, `hlg`).
    #[must_use]
    pub fn parse(name: &str) -> Option<Self> {
        match name.to_ascii_lowercase().as_str() {
            "pq" | "hdr10" | "smpte2084" => Some(Self::Pq),
            "hlg" | "arib-std-b67" => Some(Self::Hlg),
            _ => None,
        }
    }

    /// FFmpeg's name for the transfer characteristic.
    #[must_use]
    pub fn trc(self) -> &'static str {
        match self {
            Self::Pq => "smpte2084",
            Self::Hlg => "arib-std-b67",
        }
    }
}

/// SMPTE ST 2086 mastering display for SDR-in-HDR content: the content was
/// made for a BT.709/sRGB display (D65), with SDR reference white at
/// 203 cd/m² as its peak. Units: 0.00002 (chromaticity), 0.0001 cd/m².
pub const MASTERING_DISPLAY: &str =
    "G(15000,30000)B(7500,3000)R(32000,16500)WP(15635,16450)L(2030000,1)";
/// MaxCLL,MaxFALL in cd/m²: nothing is brighter than reference white.
pub const CONTENT_LIGHT: &str = "203,203";

/// How frames are fed to FFmpeg.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Input {
    /// Concatenated PNG files (lossless, compressed).
    Png,
    /// Raw 8-bit RGBA frames of a fixed size (used after motion blur).
    Rgba { width: u32, height: u32 },
    /// Raw 16-bit little-endian RGBA frames (after LUT / HDR processing).
    Rgba64 { width: u32, height: u32 },
}

impl Input {
    /// Demuxer arguments for frames on stdin.
    fn args(self) -> Vec<String> {
        let raw = |pix_fmt: &str, width: u32, height: u32| {
            ["-f", "rawvideo", "-pix_fmt", pix_fmt, "-s"]
                .map(String::from)
                .into_iter()
                .chain([format!("{width}x{height}")])
                .collect()
        };
        match self {
            Self::Png => ["-f", "image2pipe", "-c:v", "png"]
                .map(String::from)
                .to_vec(),
            Self::Rgba { width, height } => raw("rgba", width, height),
            Self::Rgba64 { width, height } => raw("rgba64le", width, height),
        }
    }
}

#[derive(Debug, Clone)]
pub struct EncodeOptions {
    pub output: PathBuf,
    pub fps: FrameRate,
    pub codec: Codec,
    /// Constant rate factor (lower = better). 18 is visually lossless.
    pub crf: u8,
    pub input: Input,
    /// HDR delivery: BT.2020, 10-bit, tagged with this transfer function.
    /// Frames must already be encoded with it (see the engine's `color`).
    pub hdr: Option<Hdr>,
}

const BT709_TAGS: [&str; 8] = [
    "-color_primaries",
    "bt709",
    "-color_trc",
    "bt709",
    "-colorspace",
    "bt709",
    "-color_range",
    "tv",
];

fn to_bt709(pix_fmt: &str) -> String {
    format!(
        "scale=out_color_matrix=bt709:out_range=tv:flags=accurate_rnd+full_chroma_int,format={pix_fmt},\
         setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv"
    )
}

const fn bt2020_tags(trc: &'static str) -> [&'static str; 8] {
    [
        "-color_primaries",
        "bt2020",
        "-color_trc",
        trc,
        "-colorspace",
        "bt2020nc",
        "-color_range",
        "tv",
    ]
}

/// The frames are already PQ/HLG-encoded BT.2020 RGB: only the matrix
/// (non-constant-luminance BT.2020) and the range are applied here.
fn to_bt2020(pix_fmt: &str, trc: &str) -> String {
    format!(
        "scale=out_color_matrix=bt2020:out_range=tv:flags=accurate_rnd+full_chroma_int,format={pix_fmt},\
         setparams=color_primaries=bt2020:color_trc={trc}:colorspace=bt2020nc:range=tv"
    )
}

/// HDR arguments after the input: codec, 10-bit format, BT.2020 tags.
fn hdr_codec_args(codec: Codec, hdr: Hdr, crf: &str) -> Vec<String> {
    let trc = hdr.trc();
    let (pix_fmt, codec_args): (&str, &[&str]) = match codec {
        Codec::H264 => (
            "yuv420p10le",
            &[
                "-c:v",
                "libx264",
                "-profile:v",
                "high10",
                "-preset",
                "medium",
                "-crf",
                crf,
            ],
        ),
        Codec::ProRes4444 => (
            "yuva444p10le",
            &["-c:v", "prores_ks", "-profile:v", "4444", "-vendor", "apl0"],
        ),
        // VP9 profile 2 (10-bit 4:2:0); libvpx has no 10-bit alpha.
        Codec::Vp9 => (
            "yuv420p10le",
            &[
                "-c:v",
                "libvpx-vp9",
                "-profile:v",
                "2",
                "-crf",
                crf,
                "-b:v",
                "0",
                "-row-mt",
                "1",
                "-deadline",
                "good",
                "-cpu-used",
                "2",
            ],
        ),
        Codec::Gif => return Vec::new(),
    };
    let mut a = vec!["-vf".to_owned(), to_bt2020(pix_fmt, trc)];
    a.extend(codec_args.iter().map(|s| (*s).to_owned()));
    a.extend(["-pix_fmt".to_owned(), pix_fmt.to_owned()]);
    a.extend(bt2020_tags(trc).map(String::from));
    if codec == Codec::H264 {
        a.extend(["-movflags", "+faststart"].map(String::from));
    }
    a
}

/// Builds FFmpeg arguments (separate for testability).
#[must_use]
pub fn ffmpeg_args(opts: &EncodeOptions) -> Vec<String> {
    let r = opts.fps.as_rational();
    let mut a: Vec<String> = [
        "-hide_banner",
        "-loglevel",
        "error",
        "-protocol_whitelist",
        "pipe,file",
    ]
    .map(String::from)
    .to_vec();
    let hdr = opts.hdr.filter(|_| opts.codec.supports_hdr());
    if hdr == Some(Hdr::Pq) {
        // Input-side options: attached to the stream, then written by the
        // encoder (H.264 SEI) or muxer (MOV mdcv/clli, WebM MasteringMetadata).
        a.extend([
            "-mastering_display".into(),
            MASTERING_DISPLAY.into(),
            "-content_light".into(),
            CONTENT_LIGHT.into(),
        ]);
    }
    a.extend(opts.input.args());
    a.extend([
        "-framerate".into(),
        format!("{}/{}", r.numer(), r.denom()),
        "-i".into(),
        "pipe:0".into(),
    ]);
    let crf = opts.crf.to_string();
    if let Some(hdr) = hdr {
        a.extend(hdr_codec_args(opts.codec, hdr, &crf));
        a.push("-y".into());
        a.push(format!("file:{}", opts.output.display()));
        return a;
    }
    let mut push = |items: &[&str]| a.extend(items.iter().map(|s| (*s).to_owned()));
    match opts.codec {
        Codec::H264 => {
            push(&[
                "-vf",
                &to_bt709("yuv420p"),
                "-c:v",
                "libx264",
                "-preset",
                "medium",
                "-crf",
                &crf,
                "-pix_fmt",
                "yuv420p",
            ]);
            push(&BT709_TAGS);
            push(&["-movflags", "+faststart"]);
        }
        Codec::ProRes4444 => {
            push(&[
                "-vf",
                &to_bt709("yuva444p10le"),
                "-c:v",
                "prores_ks",
                "-profile:v",
                "4444",
                "-vendor",
                "apl0",
                "-pix_fmt",
                "yuva444p10le",
            ]);
            push(&BT709_TAGS);
        }
        Codec::Vp9 => {
            push(&[
                "-vf",
                &to_bt709("yuva420p"),
                "-c:v",
                "libvpx-vp9",
                "-crf",
                &crf,
                "-b:v",
                "0",
                "-row-mt",
                "1",
                "-deadline",
                "good",
                "-cpu-used",
                "2",
                "-pix_fmt",
                "yuva420p",
            ]);
            push(&BT709_TAGS);
        }
        Codec::Gif => {
            push(&[
                "-vf",
                "split[a][b];[a]palettegen=stats_mode=full:reserve_transparent=1[p];[b][p]paletteuse=dither=sierra2_4a:alpha_threshold=128",
                "-loop",
                "0",
            ]);
        }
    }
    a.push("-y".into());
    // `file:` prefix: a path starting with `-` can never be read as an option.
    a.push(format!("file:{}", opts.output.display()));
    a
}

/// A running encoder process.
pub struct Encoder {
    child: Child,
    stdin: Option<ChildStdin>,
    stderr: Option<JoinHandle<String>>,
    frames: u64,
}

impl Encoder {
    /// Starts FFmpeg.
    ///
    /// # Errors
    /// Fails if the process cannot be spawned.
    pub fn spawn(ffmpeg: &Path, opts: &EncodeOptions) -> Result<Self, EncodeError> {
        if opts.hdr.is_some() && !opts.codec.supports_hdr() {
            return Err(EncodeError::Failed {
                status: "unsupported".into(),
                stderr: format!("{:?} cannot carry HDR", opts.codec),
            });
        }
        let mut child = Command::new(ffmpeg)
            .args(ffmpeg_args(opts))
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| {
                if e.kind() == std::io::ErrorKind::NotFound {
                    EncodeError::NotFound
                } else {
                    EncodeError::Io(e)
                }
            })?;
        let stdin = child.stdin.take();
        let stderr = child.stderr.take().map(|s| {
            std::thread::spawn(move || {
                BufReader::new(s)
                    .lines()
                    .map_while(Result::ok)
                    .collect::<Vec<_>>()
                    .join("\n")
            })
        });
        Ok(Self {
            child,
            stdin,
            stderr,
            frames: 0,
        })
    }

    /// Appends one frame (PNG bytes or raw RGBA, matching [`Input`]).
    ///
    /// # Errors
    /// Fails if FFmpeg exited (call [`Encoder::finish`] for its message).
    pub fn push_frame(&mut self, frame: &[u8]) -> Result<(), EncodeError> {
        let stdin = self
            .stdin
            .as_mut()
            .ok_or_else(|| EncodeError::Io(std::io::Error::other("encoder already finished")))?;
        stdin.write_all(frame)?;
        self.frames += 1;
        Ok(())
    }

    #[must_use]
    pub fn frames(&self) -> u64 {
        self.frames
    }

    /// Flushes, waits for FFmpeg and reports its errors.
    ///
    /// # Errors
    /// Returns FFmpeg's stderr if it exited unsuccessfully.
    pub fn finish(mut self) -> Result<(), EncodeError> {
        drop(self.stdin.take());
        let status = self.child.wait()?;
        let stderr = self
            .stderr
            .take()
            .and_then(|h| h.join().ok())
            .unwrap_or_default();
        if status.success() {
            Ok(())
        } else {
            Err(EncodeError::Failed {
                status: status.to_string(),
                stderr,
            })
        }
    }

    /// Kills FFmpeg (used when rendering fails midway).
    pub fn abort(mut self) {
        drop(self.stdin.take());
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn args_are_hardened_and_bt709() {
        let a = ffmpeg_args(&EncodeOptions {
            output: "out.mp4".into(),
            fps: FrameRate::ntsc_30(),
            codec: Codec::H264,
            crf: 18,
            input: Input::Png,
            hdr: None,
        });
        let s = a.join(" ");
        assert!(s.contains("-protocol_whitelist pipe,file"));
        assert!(s.contains("-framerate 30000/1001"));
        assert!(s.contains("out_color_matrix=bt709"));
        assert!(s.contains("setparams=color_primaries=bt709"));
        assert!(s.contains("-colorspace bt709"));
        assert!(s.ends_with("-y file:out.mp4"));
    }

    #[test]
    fn alpha_formats_keep_alpha_and_raw_input_has_a_size() {
        let opts = |codec| EncodeOptions {
            output: "o".into(),
            fps: FrameRate::new(30, 1).unwrap(),
            codec,
            crf: 20,
            input: Input::Rgba {
                width: 640,
                height: 360,
            },
            hdr: None,
        };
        let prores = ffmpeg_args(&opts(Codec::ProRes4444)).join(" ");
        assert!(prores.contains("-f rawvideo -pix_fmt rgba -s 640x360"));
        assert!(prores.contains("-profile:v 4444") && prores.contains("yuva444p10le"));
        assert!(
            ffmpeg_args(&opts(Codec::Vp9))
                .join(" ")
                .contains("-pix_fmt yuva420p")
        );
        assert!(
            ffmpeg_args(&opts(Codec::Gif))
                .join(" ")
                .contains("palettegen")
        );
        assert!(!Codec::H264.supports_alpha() && Codec::Vp9.supports_alpha());
        assert_eq!(Codec::parse("ProRes"), Some(Codec::ProRes4444));
        assert_eq!(Codec::Gif.audio_codec(), None);
    }

    #[test]
    fn hdr_is_10_bit_bt2020_and_tagged() {
        let opts = |codec, hdr| EncodeOptions {
            output: "o".into(),
            fps: FrameRate::new(25, 1).unwrap(),
            codec,
            crf: 18,
            input: Input::Rgba64 {
                width: 64,
                height: 32,
            },
            hdr: Some(hdr),
        };
        let pq = ffmpeg_args(&opts(Codec::H264, Hdr::Pq)).join(" ");
        assert!(pq.contains("-f rawvideo -pix_fmt rgba64le -s 64x32"));
        assert!(pq.contains("-profile:v high10") && pq.contains("-pix_fmt yuv420p10le"));
        assert!(pq.contains("out_color_matrix=bt2020"));
        assert!(pq.contains("-color_primaries bt2020 -color_trc smpte2084 -colorspace bt2020nc"));
        // Mastering metadata is an input option: it must precede `-i`.
        let md = pq.find("-mastering_display").unwrap();
        assert!(md < pq.find("-i pipe:0").unwrap());
        assert!(pq.contains("-content_light 203,203"));
        assert!(!pq.contains("bt709"));

        let hlg = ffmpeg_args(&opts(Codec::Vp9, Hdr::Hlg)).join(" ");
        assert!(hlg.contains("-profile:v 2") && hlg.contains("-color_trc arib-std-b67"));
        assert!(!hlg.contains("-mastering_display"));
        let prores = ffmpeg_args(&opts(Codec::ProRes4444, Hdr::Pq)).join(" ");
        assert!(prores.contains("yuva444p10le") && prores.contains("color_trc=smpte2084"));
        assert!(prores.ends_with("-y file:o"));

        assert_eq!(Hdr::parse("PQ"), Some(Hdr::Pq));
        assert_eq!(Hdr::parse("hlg"), Some(Hdr::Hlg));
        assert_eq!(Hdr::parse("dolby"), None);
        assert!(!Codec::Gif.supports_hdr() && Codec::Vp9.supports_hdr());
    }
}
