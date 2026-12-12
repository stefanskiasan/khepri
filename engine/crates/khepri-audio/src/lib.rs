//! Offline audio: compositions declare clips; the engine mixes them with
//! FFmpeg (separately from video, so it is exact and deterministic) and
//! normalizes loudness in two passes (EBU R128 / streaming targets).

use khepri_encode::EncodeError;
use khepri_encode::media::safe_input;
use serde_json::Value;
use std::fmt::Write as _;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

/// One audio clip, in composition seconds.
#[derive(Debug, Clone, PartialEq)]
pub struct Clip {
    pub path: PathBuf,
    /// When the clip starts in the composition.
    pub start: f64,
    /// Seconds skipped at the beginning of the file.
    pub trim_start: f64,
    /// Play at most this long (None: until file or composition ends).
    pub duration: Option<f64>,
    /// Linear gain (1.0 = unchanged).
    pub volume: f64,
    pub fade_in: f64,
    pub fade_out: f64,
}

impl Clip {
    /// Shifts the clip so the composition window starts at `offset` seconds
    /// (for partial renders). Returns None if the clip ends before it.
    #[must_use]
    pub fn shifted(&self, offset: f64) -> Option<Self> {
        let mut c = self.clone();
        c.start -= offset;
        if c.start < 0.0 {
            let cut = -c.start;
            if let Some(d) = c.duration {
                if d <= cut {
                    return None;
                }
                c.duration = Some(d - cut);
            }
            c.trim_start += cut;
            c.start = 0.0;
            c.fade_in = (c.fade_in - cut).max(0.0);
        }
        Some(c)
    }
}

/// Builds the FFmpeg filter graph mixing `clips` into `[mix]`, exactly
/// `total` seconds long (48 kHz stereo, no normalization in `amix`).
#[must_use]
pub fn filter_graph(clips: &[Clip], total: f64) -> String {
    let mut g = String::new();
    for (i, c) in clips.iter().enumerate() {
        let len = c
            .duration
            .unwrap_or(f64::INFINITY)
            .min((total - c.start).max(0.0));
        let _ = write!(
            g,
            "[{i}:a]atrim=start={:.6}:duration={len:.6},asetpts=PTS-STARTPTS,\
             aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo,volume={:.6}",
            c.trim_start, c.volume
        );
        if c.fade_in > 0.0 {
            let _ = write!(g, ",afade=t=in:st=0:d={:.6}", c.fade_in);
        }
        if c.fade_out > 0.0 && len.is_finite() {
            let _ = write!(
                g,
                ",afade=t=out:st={:.6}:d={:.6}",
                (len - c.fade_out).max(0.0),
                c.fade_out
            );
        }
        let delay_ms = (c.start * 1000.0).round();
        let _ = write!(g, ",adelay=delays={delay_ms:.0}:all=1[a{i}];");
    }
    for i in 0..clips.len() {
        let _ = write!(g, "[a{i}]");
    }
    let _ = write!(
        g,
        "amix=inputs={}:normalize=0:duration=longest:dropout_transition=0,apad=whole_dur={total:.6},atrim=duration={total:.6}[mix]",
        clips.len()
    );
    g
}

fn run(ffmpeg: &Path, args: &[String]) -> Result<String, EncodeError> {
    let out = Command::new(ffmpeg)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .output()?;
    let stderr = String::from_utf8_lossy(&out.stderr).into_owned();
    if out.status.success() {
        Ok(stderr)
    } else {
        Err(EncodeError::Failed {
            status: out.status.to_string(),
            stderr: stderr.trim().to_owned(),
        })
    }
}

/// Whether `path` has at least one audio stream. A video without sound (a
/// 3D render, a screen recording) is a valid `<Video>` and contributes nothing
/// to the mix, so callers drop such clips before mixing.
///
/// # Errors
/// ffprobe could not run or could not read the file.
pub fn has_audio(ffprobe: &Path, path: &Path) -> Result<bool, EncodeError> {
    let mut args: Vec<String> = vec![
        "-v".into(),
        "error".into(),
        "-select_streams".into(),
        "a".into(),
        "-show_entries".into(),
        "stream=index".into(),
        "-of".into(),
        "csv=p=0".into(),
    ];
    // ffprobe takes the input as the last argument; reuse the hardening.
    let input = safe_input(path);
    args.extend(input[..input.len() - 2].iter().cloned());
    args.push(input[input.len() - 1].clone());
    let out = Command::new(ffprobe)
        .args(&args)
        .stdin(Stdio::null())
        .output()?;
    if !out.status.success() {
        return Err(EncodeError::Failed {
            status: out.status.to_string(),
            stderr: String::from_utf8_lossy(&out.stderr).trim().to_owned(),
        });
    }
    Ok(!String::from_utf8_lossy(&out.stdout).trim().is_empty())
}

/// Mixes clips into a 48 kHz stereo float WAV of exactly `total` seconds.
///
/// # Errors
/// FFmpeg failures (e.g. unreadable clip).
pub fn mix(ffmpeg: &Path, clips: &[Clip], total: f64, out_wav: &Path) -> Result<(), EncodeError> {
    let mut args: Vec<String> = vec![
        "-hide_banner".into(),
        "-loglevel".into(),
        "error".into(),
        "-nostdin".into(),
    ];
    for c in clips {
        args.extend(safe_input(&c.path));
    }
    args.extend([
        "-filter_complex".into(),
        filter_graph(clips, total),
        "-map".into(),
        "[mix]".into(),
        "-c:a".into(),
        "pcm_f32le".into(),
        "-ar".into(),
        "48000".into(),
        // Hard cap: the output can never exceed the composition length.
        "-t".into(),
        format!("{total:.6}"),
        "-y".into(),
        format!("file:{}", out_wav.display()),
    ]);
    run(ffmpeg, &args).map(|_| ())
}

/// Writes `wav` (optionally through `filter`, e.g. loudness normalization) as
/// a 24-bit 48 kHz WAV of exactly `duration` seconds.
///
/// # Errors
/// FFmpeg failures.
pub fn write_wav(
    ffmpeg: &Path,
    wav: &Path,
    filter: Option<&str>,
    duration: f64,
    out: &Path,
) -> Result<(), EncodeError> {
    let mut args: Vec<String> = vec![
        "-hide_banner".into(),
        "-loglevel".into(),
        "error".into(),
        "-nostdin".into(),
    ];
    args.extend(safe_input(wav));
    if let Some(f) = filter {
        args.extend(["-af".into(), f.to_owned()]);
    }
    args.extend([
        "-c:a".into(),
        "pcm_s24le".into(),
        "-ar".into(),
        "48000".into(),
        "-t".into(),
        format!("{duration:.6}"),
        "-y".into(),
        format!("file:{}", out.display()),
    ]);
    run(ffmpeg, &args).map(|_| ())
}

/// Loudness measured by FFmpeg's `loudnorm` (first pass).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Loudness {
    pub integrated: f64,
    pub true_peak: f64,
    pub lra: f64,
    pub threshold: f64,
    pub offset: f64,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Target {
    /// Integrated loudness in LUFS (-14 streaming/social, -23 EBU R128 broadcast).
    pub lufs: f64,
    /// True-peak ceiling in dBTP.
    pub true_peak: f64,
    pub lra: f64,
}

impl Default for Target {
    fn default() -> Self {
        Self {
            lufs: -14.0,
            true_peak: -1.0,
            lra: 11.0,
        }
    }
}

fn num(v: &Value, k: &str) -> Option<f64> {
    v.get(k)?.as_str()?.trim().parse().ok()
}

/// Parses the JSON block `loudnorm=print_format=json` writes to stderr.
#[must_use]
pub fn parse_loudnorm(stderr: &str) -> Option<Loudness> {
    let start = stderr.rfind('{')?;
    let end = stderr[start..].find('}')? + start + 1;
    let v: Value = serde_json::from_str(&stderr[start..end]).ok()?;
    Some(Loudness {
        integrated: num(&v, "input_i")?,
        true_peak: num(&v, "input_tp")?,
        lra: num(&v, "input_lra")?,
        threshold: num(&v, "input_thresh")?,
        offset: num(&v, "target_offset")?,
    })
}

/// First loudnorm pass. Returns None for silence (nothing to normalize).
///
/// # Errors
/// FFmpeg failures.
pub fn measure(ffmpeg: &Path, wav: &Path, target: Target) -> Result<Option<Loudness>, EncodeError> {
    let mut args: Vec<String> = vec!["-hide_banner".into(), "-nostdin".into()];
    args.extend(safe_input(wav));
    args.extend([
        "-af".into(),
        format!(
            "loudnorm=I={}:TP={}:LRA={}:print_format=json",
            target.lufs, target.true_peak, target.lra
        ),
        "-f".into(),
        "null".into(),
        "-".into(),
    ]);
    let stderr = run(ffmpeg, &args)?;
    Ok(parse_loudnorm(&stderr).filter(|l| l.integrated.is_finite() && l.integrated > -70.0))
}

/// Second-pass filter (linear mode: constant gain, no "pumping").
#[must_use]
pub fn normalize_filter(m: &Loudness, target: Target) -> String {
    format!(
        "loudnorm=I={}:TP={}:LRA={}:measured_I={}:measured_TP={}:measured_LRA={}:measured_thresh={}:offset={}:linear=true,\
         aresample=48000",
        target.lufs,
        target.true_peak,
        target.lra,
        m.integrated,
        m.true_peak,
        m.lra,
        m.threshold,
        m.offset
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn clip(start: f64) -> Clip {
        Clip {
            path: "a.wav".into(),
            start,
            trim_start: 0.0,
            duration: Some(2.0),
            volume: 0.5,
            fade_in: 0.25,
            fade_out: 0.5,
        }
    }

    #[test]
    fn graph_mixes_without_normalizing_and_has_exact_length() {
        let g = filter_graph(&[clip(0.0), clip(1.5)], 4.0);
        assert!(g.contains("[0:a]atrim=start=0.000000:duration=2.000000"));
        assert!(g.contains("adelay=delays=1500:all=1[a1]"));
        assert!(g.contains("afade=t=out:st=1.500000:d=0.500000"));
        assert!(g.contains("amix=inputs=2:normalize=0"));
        // `apad` alone pads forever (an unbounded file); it must be bounded.
        assert!(
            g.contains("apad=whole_dur=4.000000,atrim=duration=4.000000[mix]"),
            "{g}"
        );
        assert!(!g.contains("apad,"));
    }

    #[test]
    fn clips_are_cut_to_the_composition() {
        let g = filter_graph(&[clip(3.0)], 4.0);
        assert!(g.contains("duration=1.000000"), "{g}");
    }

    #[test]
    fn shifting_for_partial_renders() {
        let c = clip(1.0).shifted(1.5).unwrap();
        assert!((c.trim_start - 0.5).abs() < 1e-9 && c.start == 0.0);
        assert_eq!(c.duration, Some(1.5));
        assert!(clip(0.0).shifted(3.0).is_none());
        assert_eq!(clip(2.0).shifted(1.0).unwrap().start, 1.0);
    }

    #[test]
    fn parses_loudnorm_json() {
        let stderr = r#"[Parsed_loudnorm_0 @ 0x1]
{
	"input_i" : "-23.54",
	"input_tp" : "-5.10",
	"input_lra" : "1.20",
	"input_thresh" : "-33.70",
	"output_i" : "-14.02",
	"target_offset" : "0.02"
}"#;
        let l = parse_loudnorm(stderr).unwrap();
        assert!((l.integrated + 23.54).abs() < 1e-9);
        assert!((l.offset - 0.02).abs() < 1e-9);
        assert!(normalize_filter(&l, Target::default()).contains("linear=true"));
    }

    /// Needs FFmpeg + ffprobe (KHEPRI_FFMPEG / PATH); skipped otherwise.
    #[test]
    fn silent_videos_are_recognized() {
        let ffmpeg = std::env::var_os("KHEPRI_FFMPEG")
            .map_or_else(|| PathBuf::from("ffmpeg"), PathBuf::from);
        let Some(ffprobe) = khepri_encode::video::find_ffprobe(&ffmpeg) else {
            eprintln!("skipped: no ffprobe");
            return;
        };
        let dir = std::env::temp_dir().join(format!("khepri-has-audio-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let make = |name: &str, extra: &[&str]| {
            let out = dir.join(name);
            let mut args = vec![
                "-v",
                "error",
                "-y",
                "-f",
                "lavfi",
                "-i",
                "color=s=32x32:d=0.2",
            ];
            args.extend_from_slice(extra);
            args.extend(["-shortest", out.to_str().unwrap()]);
            let ok = Command::new(&ffmpeg)
                .args(&args)
                .status()
                .is_ok_and(|s| s.success());
            ok.then_some(out)
        };
        let Some(silent) = make("silent.mp4", &[]) else {
            eprintln!("skipped: ffmpeg could not make test media");
            return;
        };
        let loud = make("loud.mp4", &["-f", "lavfi", "-i", "sine=d=0.2"]).unwrap();
        assert!(!has_audio(&ffprobe, &silent).unwrap());
        assert!(has_audio(&ffprobe, &loud).unwrap());
        assert!(has_audio(&ffprobe, &dir.join("missing.mp4")).is_err());
        std::fs::remove_dir_all(&dir).ok();
    }
}
