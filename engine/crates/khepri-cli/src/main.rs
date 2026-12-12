//! `khepri` — command line entry point.

use std::io::Write;
use std::path::PathBuf;
use std::process::ExitCode;

const VERSION: &str = env!("CARGO_PKG_VERSION");

const HELP: &str = "\
khepri — deterministic, secure-by-default programmatic video

USAGE:
    khepri <COMMAND> [OPTIONS]

COMMANDS:
    render <BUNDLE_DIR>   Render a bundled composition to MP4
        -o, --output <FILE>       Output file                [default: out.mp4]
        -j, --concurrency <N>     Pages rendering in parallel [default: half the cores, max 8]
            --crf <N>             Quality, lower is better    [default: 18]
            --loudness <LUFS|off> Normalize audio (two-pass)  [default: -14; broadcast: -23]
            --format <F>          mp4 | prores (alpha) | webm (alpha) | gif | png (sequence)
                                  [default: from the output extension]
            --motion-blur <N>     True motion blur: N sub-frames per frame, averaged in linear light
            --shutter <DEG>       Shutter angle for motion blur [default: 180]
            --lut <FILE.cube>     Apply a 3D LUT (Adobe/Resolve .cube, size <= 65) to every frame
            --hdr <pq|hlg>        Deliver BT.2020 10-bit HDR (SDR content, reference white
                                  203 cd/m²): prores, webm (VP9 profile 2), mp4 (H.264 High 10)
            --chunks <N>          Render as N parallel segments (separate browsers), then join
            --segment             Write a video-only segment + <output>.json (for `concat`)
            --cache <DIR>         Reuse segments with identical content (bundle, props, options)
            --otio [FILE.otio]    Also write an OpenTimelineIO timeline (video, audio clips,
                                  named sequences, captions) [default: <output>.otio];
                                  audio sources are copied to <FILE>.otio.media/
    concat <SEG>... -o <FILE> --bundle <DIR>
                          Join segments rendered anywhere (stream copy) and mix the audio
    verify <BUNDLE_DIR>   Prove frames are reproducible (two fresh browsers,
                          opposite orders, plus a repeat) — exits 1 on mismatch
            --samples <N>         Frames to check             [default: 24]
            --save-diffs <DIR>    Write mismatching frame pairs here
    browser install       Download the pinned, hash-verified chrome-headless-shell
    browser path          Print the browser Khepri will use

    Shared options for render and verify:
            --props <JSON>        Props as JSON (validated by the composition schema)
            --frames <A-B>        Only frames A..=B
            --seed <TEXT>         Seed for Math.random/crypto in the page [default: khepri]
            --size <S>            Composition size: a label (9:16, 1080x1920), index, or `all`
            --transparent         Transparent background (prores, webm, gif, png)
            --gl <off|cpu|gpu>    WebGL for 3D (Three.js …): cpu = SwiftShader, identical pixels
                                  per CPU architecture; gpu = fast, pixels depend on the GPU
                                  [default: off]
        -v, --verbose             Show page console output

    check <BUNDLE_DIR>    Layout lint on sampled frames: text outside the frame or clipped,
                          tiny text, platform safe areas (9:16). Exit 1 on errors.
            --samples <N> [--min-font <PX>] [--json] [--strict]
    info <BUNDLE_DIR>     Composition metadata as JSON (fps, duration, sizes)

OPTIONS:
    -h, --help       Print help
    -V, --version    Print version

Most users run `npx khepri render video.ts` (the npm CLI bundles TypeScript
and calls this engine).
";

type Res = Result<ExitCode, String>;

fn main() -> ExitCode {
    match run() {
        Ok(code) => code,
        Err(e) => {
            eprintln!("khepri: {e}");
            ExitCode::FAILURE
        }
    }
}

#[allow(clippy::needless_pass_by_value)] // used as `map_err(err)`
fn err(e: impl ToString) -> String {
    e.to_string()
}

fn run() -> Res {
    use lexopt::prelude::*;
    let mut parser = lexopt::Parser::from_env();
    let Some(arg) = parser.next().map_err(err)? else {
        print!("{HELP}");
        return Ok(ExitCode::SUCCESS);
    };
    match arg {
        Short('h') | Long("help") => {
            print!("{HELP}");
            Ok(ExitCode::SUCCESS)
        }
        Short('V') | Long("version") => {
            println!("khepri {VERSION}");
            Ok(ExitCode::SUCCESS)
        }
        Value(cmd) => match cmd.to_string_lossy().as_ref() {
            "help" => {
                print!("{HELP}");
                Ok(ExitCode::SUCCESS)
            }
            "render" => cmd_render(&mut parser),
            "verify" => cmd_verify(&mut parser),
            "browser" => cmd_browser(&mut parser),
            "media-frame" => cmd_media_frame(&mut parser),
            "concat" => cmd_concat(&mut parser),
            "check" => cmd_check(&mut parser),
            "info" => cmd_info(&mut parser),
            c @ ("capture" | "studio") => Err(format!("`{c}` is not implemented in the engine")),
            other => Err(format!("unknown command `{other}` (see `khepri --help`)")),
        },
        other => Err(other.unexpected().to_string()),
    }
}

fn parse_frames(s: &str) -> Result<std::ops::Range<u64>, String> {
    let (a, b) = s
        .split_once('-')
        .ok_or_else(|| format!("--frames expects A-B, got `{s}`"))?;
    let a: u64 = a.trim().parse().map_err(|_| format!("bad frame `{a}`"))?;
    let b: u64 = b.trim().parse().map_err(|_| format!("bad frame `{b}`"))?;
    if b < a {
        return Err(format!("--frames {a}-{b}: end before start"));
    }
    Ok(a..b + 1)
}

/// An owned command-line argument (lexopt's `Arg` borrows the parser).
enum Arg {
    Short(char),
    Long(String),
    Value(std::ffi::OsString),
}

impl Arg {
    fn own(a: lexopt::Arg<'_>) -> Self {
        match a {
            lexopt::Arg::Short(c) => Self::Short(c),
            lexopt::Arg::Long(l) => Self::Long(l.to_owned()),
            lexopt::Arg::Value(v) => Self::Value(v),
        }
    }

    fn unexpected(self) -> String {
        match self {
            Self::Short(c) => format!("unexpected option -{c}"),
            Self::Long(l) => format!("unexpected option --{l}"),
            Self::Value(v) => format!("unexpected argument {}", v.to_string_lossy()),
        }
    }
}

/// Options shared by render and verify.
#[derive(Default)]
struct Common {
    bundle: Option<PathBuf>,
    props: Option<serde_json::Value>,
    frames: Option<std::ops::Range<u64>>,
    seed: Option<String>,
    verbose: bool,
    size: Option<String>,
    transparent: bool,
    gl: khepri_browser::Gl,
}

impl Common {
    /// Tries to consume a shared option; returns false if `arg` is not one.
    fn take(&mut self, arg: &Arg, parser: &mut lexopt::Parser) -> Result<bool, String> {
        match arg {
            Arg::Long(l) if l == "props" => {
                let raw = parser.value().map_err(err)?;
                self.props = Some(
                    serde_json::from_str(&raw.to_string_lossy())
                        .map_err(|e| format!("--props is not valid JSON: {e}"))?,
                );
            }
            Arg::Long(l) if l == "frames" => {
                self.frames = Some(parse_frames(
                    &parser.value().map_err(err)?.to_string_lossy(),
                )?);
            }
            Arg::Long(l) if l == "seed" => {
                self.seed = Some(parser.value().map_err(err)?.to_string_lossy().into_owned());
            }
            Arg::Long(l) if l == "size" => {
                self.size = Some(parser.value().map_err(err)?.to_string_lossy().into_owned());
            }
            Arg::Long(l) if l == "transparent" => self.transparent = true,
            Arg::Long(l) if l == "gl" => {
                let v = parser.value().map_err(err)?.to_string_lossy().into_owned();
                self.gl = khepri_browser::Gl::parse(&v)
                    .ok_or_else(|| format!("--gl must be off, cpu or gpu (got {v:?})"))?;
            }
            Arg::Short('v') => self.verbose = true,
            Arg::Long(l) if l == "verbose" => self.verbose = true,
            Arg::Value(v) if self.bundle.is_none() => self.bundle = Some(PathBuf::from(v)),
            _ => return Ok(false),
        }
        Ok(true)
    }

    fn into_source(self, cmd: &str) -> Result<khepri_render::Source, String> {
        let bundle = self
            .bundle
            .ok_or_else(|| format!("{cmd} needs a bundle directory (see `khepri --help`)"))?;
        let exe = khepri_browser::locate().map_err(err)?;
        if !exe.verified {
            eprintln!(
                "khepri: warning: using an unverified browser from KHEPRI_CHROME ({})",
                exe.path.display()
            );
        }
        Ok(khepri_render::Source {
            bundle,
            chrome: exe.path,
            props: self.props,
            seed: self.seed.unwrap_or_else(|| "khepri".into()),
            verbose: self.verbose,
            ffmpeg: khepri_encode::find_ffmpeg(),
            size: self.size,
            transparent: self.transparent,
            gl: self.gl,
        })
    }
}

fn parse_num<T: std::str::FromStr>(parser: &mut lexopt::Parser, name: &str) -> Result<T, String> {
    parser
        .value()
        .map_err(err)?
        .to_string_lossy()
        .parse()
        .map_err(|_| format!("{name} expects a number"))
}

#[allow(clippy::too_many_lines)] // a flat option parser reads best as one function
fn cmd_render(parser: &mut lexopt::Parser) -> Res {
    let mut common = Common::default();
    let mut output = PathBuf::from("out.mp4");
    let mut crf: u8 = 18;
    let mut concurrency = khepri_render::default_concurrency();
    let mut loudness = Some(khepri_audio::Target::default());
    let mut format: Option<khepri_render::OutputFormat> = None;
    let mut blur_samples: Option<u32> = None;
    let mut shutter = 180.0_f64;
    let mut segment = false;
    let mut cache: Option<PathBuf> = None;
    let mut chunks: Option<usize> = None;
    let mut otio: Option<Option<PathBuf>> = None;
    let mut lut: Option<std::sync::Arc<khepri_render::color::Lut>> = None;
    let mut hdr: Option<khepri_render::Hdr> = None;
    while let Some(arg) = parser.next().map_err(err)?.map(Arg::own) {
        if common.take(&arg, parser)? {
            continue;
        }
        match arg {
            Arg::Long(l) if l == "otio" => otio = Some(parse_otio(parser)?),
            Arg::Short('o') => output = parser.value().map_err(err)?.into(),
            Arg::Long(l) if l == "output" => output = parser.value().map_err(err)?.into(),
            Arg::Short('j') => {
                concurrency = parse_num::<usize>(parser, "--concurrency")?.clamp(1, 64);
            }
            Arg::Long(l) if l == "concurrency" => {
                concurrency = parse_num::<usize>(parser, "--concurrency")?.clamp(1, 64);
            }
            Arg::Long(l) if l == "format" => {
                let v = parser
                    .value()
                    .map_err(err)?
                    .to_string_lossy()
                    .to_ascii_lowercase();
                format = Some(if v == "png" || v == "png-sequence" {
                    khepri_render::OutputFormat::PngSequence
                } else {
                    khepri_render::OutputFormat::Video(
                        khepri_render::Codec::parse(&v)
                            .ok_or("--format: mp4, prores, webm, gif or png")?,
                    )
                });
            }
            Arg::Long(l) if l == "segment" => segment = true,
            Arg::Long(l) if l == "cache" => cache = Some(parser.value().map_err(err)?.into()),
            Arg::Long(l) if l == "chunks" => {
                chunks = Some(parse_num::<usize>(parser, "--chunks")?.clamp(1, 256));
            }
            Arg::Long(l) if l == "motion-blur" => {
                blur_samples = Some(parse_num(parser, "--motion-blur")?);
            }
            Arg::Long(l) if l == "shutter" => shutter = parse_num(parser, "--shutter")?,
            Arg::Long(l) if l == "lut" => {
                let path = PathBuf::from(parser.value().map_err(err)?);
                lut = Some(std::sync::Arc::new(khepri_render::color::Lut::load(&path)?));
            }
            Arg::Long(l) if l == "hdr" => {
                let v = parser.value().map_err(err)?.to_string_lossy().into_owned();
                hdr = Some(khepri_render::Hdr::parse(&v).ok_or("--hdr expects pq or hlg")?);
            }
            Arg::Long(l) if l == "loudness" => {
                let v = parser.value().map_err(err)?.to_string_lossy().into_owned();
                loudness = if v == "off" {
                    None
                } else {
                    let lufs: f64 = v
                        .parse()
                        .ok()
                        .filter(|x: &f64| (-70.0..=-5.0).contains(x))
                        .ok_or("--loudness expects LUFS between -70 and -5, or `off`")?;
                    Some(khepri_audio::Target {
                        lufs,
                        ..khepri_audio::Target::default()
                    })
                };
            }
            Arg::Long(l) if l == "crf" => {
                crf = parse_num(parser, "--crf")?;
                if crf > 51 {
                    return Err("--crf must be 0-51".into());
                }
            }
            other => return Err(other.unexpected()),
        }
    }
    // `-o out/video.mp4` should just work: create the output's folder.
    if let Some(parent) = output.parent().filter(|p| !p.as_os_str().is_empty()) {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("cannot create {}: {e}", parent.display()))?;
    }
    let frames = common.frames.clone();
    let size_all = common.size.as_deref() == Some("all");
    if size_all {
        common.size = None;
    }
    let source = common.into_source("render")?;
    let ffmpeg = khepri_encode::find_ffmpeg()
        .ok_or_else(|| khepri_encode::EncodeError::NotFound.to_string())?;
    let format = format.unwrap_or_else(|| infer_format(&output));
    let motion_blur = blur_samples.map(|samples| khepri_render::MotionBlur { samples, shutter });
    if otio.is_some() && (chunks.is_some() || segment) {
        return Err("--otio cannot be combined with --chunks / --segment".into());
    }
    let otio = otio.map(|p| p.unwrap_or_else(|| default_otio(&output)));

    let base = khepri_render::RenderOptions {
        source,
        output,
        ffmpeg,
        frames,
        crf,
        concurrency,
        loudness,
        format,
        motion_blur,
        segment,
        cache,
        otio,
        lut,
        hdr,
    };
    if let Some(n) = chunks {
        render_chunked(&base, n)?;
    } else if size_all {
        render_all_sizes(&base)?;
    } else {
        render_one(&base)?;
    }
    Ok(ExitCode::SUCCESS)
}

/// `--otio`, `--otio=FILE` or `--otio FILE.otio` (a following value is only
/// taken when it ends in `.otio`, so `--otio <bundle>` keeps working).
fn parse_otio(parser: &mut lexopt::Parser) -> Result<Option<PathBuf>, String> {
    let value = match parser.optional_value() {
        Some(v) => Some(v),
        None => parser.raw_args().map_err(err)?.next_if(|a| {
            let a = a.to_string_lossy();
            !a.starts_with('-') && a.to_ascii_lowercase().ends_with(".otio")
        }),
    };
    match value {
        Some(v) if v.is_empty() => Err("--otio= needs a file name".into()),
        Some(v) => Ok(Some(PathBuf::from(v))),
        None => Ok(None),
    }
}

/// `out.mp4` → `out.otio`; a PNG directory `frames/` → `frames.otio`.
fn default_otio(output: &std::path::Path) -> PathBuf {
    let s = output.to_string_lossy();
    let trimmed = s.trim_end_matches(['/', '\\']);
    let base = PathBuf::from(if trimmed.is_empty() { "out" } else { trimmed });
    if s.len() != trimmed.len() {
        let mut name = base.as_os_str().to_owned();
        name.push(".otio");
        return PathBuf::from(name);
    }
    base.with_extension("otio")
}

/// Output format from the file name: `.mov` → ProRes, `.webm`, `.gif`, a
/// trailing `/` → PNG sequence, anything else → H.264 MP4.
fn infer_format(output: &std::path::Path) -> khepri_render::OutputFormat {
    if output.to_string_lossy().ends_with('/') {
        return khepri_render::OutputFormat::PngSequence;
    }
    let ext = output.extension().and_then(|e| e.to_str()).unwrap_or("mp4");
    khepri_render::OutputFormat::Video(
        khepri_render::Codec::parse(ext).unwrap_or(khepri_render::Codec::H264),
    )
}

/// `khepri info <bundle>`: prints the composition's metadata as JSON.
fn cmd_info(parser: &mut lexopt::Parser) -> Res {
    let mut common = Common::default();
    while let Some(arg) = parser.next().map_err(err)?.map(Arg::own) {
        if !common.take(&arg, parser)? {
            return Err(arg.unexpected());
        }
    }
    let source = common.into_source("info")?;
    let m = khepri_render::probe(&source).map_err(err)?;
    let r = m.fps.as_rational();
    let doc = serde_json::json!({
        "id": m.id, "fps": [r.numer(), r.denom()], "durationInFrames": m.duration_in_frames,
        "width": m.width, "height": m.height, "sizes": m.sizes,
    });
    println!("{}", serde_json::to_string_pretty(&doc).unwrap_or_default());
    Ok(ExitCode::SUCCESS)
}

/// `khepri check <bundle>`: layout lint on sampled frames. Exit 1 on errors
/// (or on warnings with --strict).
fn cmd_check(parser: &mut lexopt::Parser) -> Res {
    let mut common = Common::default();
    let mut samples = 24usize;
    let mut json_out = false;
    let mut strict = false;
    let mut min_font = 24.0;
    while let Some(arg) = parser.next().map_err(err)?.map(Arg::own) {
        if common.take(&arg, parser)? {
            continue;
        }
        match arg {
            Arg::Long(l) if l == "samples" => {
                samples = parse_num::<usize>(parser, "--samples")?.clamp(1, 10_000);
            }
            Arg::Long(l) if l == "min-font" => min_font = parse_num(parser, "--min-font")?,
            Arg::Long(l) if l == "json" => json_out = true,
            Arg::Long(l) if l == "strict" => strict = true,
            other => return Err(other.unexpected()),
        }
    }
    let frames = common.frames.clone();
    let source = common.into_source("check")?;
    let report = khepri_render::check(&source, frames, samples, min_font).map_err(err)?;
    let errors = report
        .issues
        .iter()
        .filter(|i| i.severity == "error")
        .count();
    let warnings = report.issues.len() - errors;
    if json_out {
        let issues: Vec<_> = report
            .issues
            .iter()
            .map(|i| serde_json::json!({ "kind": i.kind, "severity": i.severity, "selector": i.selector, "text": i.text, "frames": i.frames, "detail": i.detail }))
            .collect();
        println!("{}", serde_json::to_string_pretty(&serde_json::json!({ "id": report.meta.id, "checked": report.checked, "issues": issues })).unwrap_or_default());
    } else {
        for i in &report.issues {
            let mark = if i.severity == "error" { "✗" } else { "⚠" };
            let frames = if i.frames.len() > 6 {
                format!(
                    "{}–{} ({} samples)",
                    i.frames[0],
                    i.frames[i.frames.len() - 1],
                    i.frames.len()
                )
            } else {
                i.frames
                    .iter()
                    .map(u64::to_string)
                    .collect::<Vec<_>>()
                    .join(", ")
            };
            eprintln!(
                "{mark} {:<9} {} \"{}\" — frames {frames}",
                i.kind, i.selector, i.text
            );
        }
        eprintln!(
            "{} {}: {errors} error(s), {warnings} warning(s) in {} sampled frames ({}x{})",
            if errors == 0 { "✓" } else { "✗" },
            report.meta.id,
            report.checked.len(),
            report.meta.width,
            report.meta.height
        );
    }
    Ok(if errors > 0 || (strict && warnings > 0) {
        ExitCode::from(1)
    } else {
        ExitCode::SUCCESS
    })
}

/// Local distributed rendering with the cloud protocol: N browsers render
/// contiguous segments in parallel (cached by content), then `concat` joins
/// them by stream copy and mixes the audio once.
fn render_chunked(base: &khepri_render::RenderOptions, n: usize) -> Result<(), String> {
    let started = std::time::Instant::now();
    let meta = khepri_render::probe(&base.source).map_err(err)?;
    let range = base.frames.clone().unwrap_or(0..meta.duration_in_frames);
    let total = range.end.saturating_sub(range.start);
    let n = n.min(usize::try_from(total).unwrap_or(1)).max(1);
    let ext = match base.format {
        khepri_render::OutputFormat::Video(c) => c.extension(),
        khepri_render::OutputFormat::PngSequence => {
            return Err("--chunks needs a video format".into());
        }
    };
    let work = khepri_render::private_temp_dir("khepri-chunks").map_err(err)?;
    let per = base.concurrency.div_ceil(n).max(1);
    let mut jobs = Vec::new();
    let n64 = n as u64;
    for k in 0..n64 {
        let a = range.start + total * k / n64;
        let b = range.start + total * (k + 1) / n64;
        let mut o = base.clone();
        o.frames = Some(a..b);
        o.segment = true;
        o.concurrency = per;
        o.output = work.join(format!("segment-{k:04}.{ext}"));
        jobs.push(o);
    }
    eprintln!("rendering {total} frames as {n} segments ({per} pages each) …");
    let results: Vec<Result<khepri_render::RenderReport, String>> = std::thread::scope(|s| {
        let handles: Vec<_> = jobs
            .iter()
            .map(|o| s.spawn(move || khepri_render::render(o, |_, _| {}).map_err(err)))
            .collect();
        handles
            .into_iter()
            .map(|h| {
                h.join()
                    .unwrap_or_else(|_| Err("segment thread panicked".into()))
            })
            .collect()
    });
    let mut cached = 0;
    for (k, r) in results.iter().enumerate() {
        match r {
            Ok(rep) => {
                cached += usize::from(rep.cached);
                eprintln!(
                    "  segment {k}: {} frames{}",
                    rep.frames,
                    if rep.cached { " (cache)" } else { "" }
                );
            }
            Err(e) => {
                let _ = std::fs::remove_dir_all(&work);
                return Err(format!("segment {k} failed: {e}"));
            }
        }
    }
    let report = khepri_render::segment::concat(&khepri_render::segment::ConcatOptions {
        segments: jobs.iter().map(|o| o.output.clone()).collect(),
        bundle: base.source.bundle.clone(),
        output: base.output.clone(),
        ffmpeg: base.ffmpeg.clone(),
        loudness: base.loudness,
    })
    .map_err(err);
    let _ = std::fs::remove_dir_all(&work);
    let report = report?;
    eprintln!(
        "✓ {} → {} ({} frames, {} segments, {cached} from cache) in {:.1}s",
        meta.id,
        base.output.display(),
        report.frames,
        report.segments,
        started.elapsed().as_secs_f64()
    );
    if let Some(a) = report.audio {
        if let (Some(m), Some(t)) = (a.measured_lufs, a.target_lufs) {
            eprintln!(
                "♪ {} audio clip(s) mixed, loudness {m:.1} → {t:.1} LUFS",
                a.clips
            );
        }
    }
    Ok(())
}

/// `khepri concat <seg>... -o out --bundle DIR`: joins segments rendered with
/// `--segment` (on any machine) and mixes the audio.
fn cmd_concat(parser: &mut lexopt::Parser) -> Res {
    let mut segments = Vec::new();
    let mut output = PathBuf::from("out.mp4");
    let mut bundle: Option<PathBuf> = None;
    let mut loudness = Some(khepri_audio::Target::default());
    while let Some(arg) = parser.next().map_err(err)?.map(Arg::own) {
        match arg {
            Arg::Short('o') => output = parser.value().map_err(err)?.into(),
            Arg::Long(l) if l == "output" => output = parser.value().map_err(err)?.into(),
            Arg::Long(l) if l == "bundle" => bundle = Some(parser.value().map_err(err)?.into()),
            Arg::Long(l) if l == "loudness" => {
                let v = parser.value().map_err(err)?.to_string_lossy().into_owned();
                loudness = if v == "off" {
                    None
                } else {
                    Some(khepri_audio::Target {
                        lufs: v.parse().map_err(|_| "--loudness expects LUFS or off")?,
                        ..khepri_audio::Target::default()
                    })
                };
            }
            Arg::Value(v) => segments.push(PathBuf::from(v)),
            other => return Err(other.unexpected()),
        }
    }
    let bundle = bundle.ok_or("concat needs --bundle DIR (to resolve audio files)")?;
    let ffmpeg = khepri_encode::find_ffmpeg()
        .ok_or_else(|| khepri_encode::EncodeError::NotFound.to_string())?;
    let report = khepri_render::segment::concat(&khepri_render::segment::ConcatOptions {
        segments,
        bundle,
        output: output.clone(),
        ffmpeg,
        loudness,
    })
    .map_err(err)?;
    eprintln!(
        "✓ {} segments → {} ({} frames)",
        report.segments,
        output.display(),
        report.frames
    );
    Ok(ExitCode::SUCCESS)
}

/// One render per composition size: out.mp4 → out-9x16.mp4, out-16x9.mp4, …
fn render_all_sizes(base: &khepri_render::RenderOptions) -> Result<(), String> {
    let meta = khepri_render::probe(&base.source).map_err(err)?;
    if meta.sizes.is_empty() {
        return Err("the composition does not list its sizes".into());
    }
    let output = &base.output;
    for label in &meta.sizes {
        let stem = output
            .file_stem()
            .map_or_else(|| "out".into(), |s| s.to_string_lossy().into_owned());
        let suffix = label.replace(':', "x");
        let file = match output.extension() {
            Some(ext) => {
                output.with_file_name(format!("{stem}-{suffix}.{}", ext.to_string_lossy()))
            }
            None => output.with_file_name(format!("{stem}-{suffix}")),
        };
        let mut opts = base.clone();
        opts.source.size = Some(label.clone());
        opts.otio = base.otio.as_ref().map(|o| {
            let stem = o
                .file_stem()
                .map_or_else(|| "out".into(), |s| s.to_string_lossy().into_owned());
            o.with_file_name(format!("{stem}-{suffix}.otio"))
        });
        opts.output = file;
        eprintln!("— size {label} → {}", opts.output.display());
        render_one(&opts)?;
    }
    Ok(())
}

fn render_one(opts: &khepri_render::RenderOptions) -> Result<(), String> {
    let output = &opts.output;
    let mut last = std::time::Instant::now();
    let report = khepri_render::render(opts, |done, total| {
        if done == total || last.elapsed().as_millis() > 200 {
            last = std::time::Instant::now();
            eprint!("\rrendering frame {done}/{total}");
            let _ = std::io::stderr().flush();
        }
    })
    .map_err(|e| {
        eprintln!();
        e.to_string()
    })?;
    eprintln!();
    let secs = report.elapsed.as_secs_f64();
    #[allow(clippy::cast_precision_loss)]
    let fps = report.frames as f64 / secs.max(1e-9);
    eprintln!(
        "✓ {} → {} ({}x{}, {} frames @ {} fps) in {secs:.1}s ({fps:.1} frames/s, {} pages)",
        report.meta.id,
        output.display(),
        report.meta.width,
        report.meta.height,
        report.frames,
        report.meta.fps.as_rational(),
        report.concurrency,
    );
    if let Some(a) = &report.audio {
        if let Some(note) = &a.note {
            eprintln!("♪ {note}");
        }
        match (a.measured_lufs, a.target_lufs) {
            (Some(m), Some(t)) => eprintln!(
                "♪ {} audio clip(s) mixed, loudness {m:.1} → {t:.1} LUFS (EBU R128, two-pass)",
                a.clips
            ),
            _ => eprintln!("♪ {} audio clip(s) mixed (loudness unchanged)", a.clips),
        }
    }
    if let Some(otio) = &report.otio {
        eprintln!("⧉ timeline → {} (OpenTimelineIO)", otio.display());
    }
    print_blocked(&report.blocked_requests);
    Ok(())
}

fn print_blocked(blocked: &[String]) {
    if !blocked.is_empty() {
        eprintln!(
            "⚠ blocked {} network request(s) (rendering is offline by design):",
            blocked.len()
        );
        for u in blocked.iter().take(10) {
            eprintln!("    {u}");
        }
    }
}

fn cmd_verify(parser: &mut lexopt::Parser) -> Res {
    let mut common = Common::default();
    let mut samples = 24usize;
    let mut save_diffs = None;
    while let Some(arg) = parser.next().map_err(err)?.map(Arg::own) {
        if common.take(&arg, parser)? {
            continue;
        }
        match arg {
            Arg::Long(l) if l == "samples" => {
                samples = parse_num::<usize>(parser, "--samples")?.clamp(2, 10_000);
            }
            Arg::Long(l) if l == "save-diffs" => {
                save_diffs = Some(PathBuf::from(parser.value().map_err(err)?));
            }
            other => return Err(other.unexpected()),
        }
    }
    let frames = common.frames.clone();
    let source = common.into_source("verify")?;
    eprintln!("verifying: two fresh browsers, opposite orders, plus a repeat …");
    let report = khepri_render::verify(&khepri_render::VerifyOptions {
        source,
        frames,
        samples,
        save_diffs: save_diffs.clone(),
    })
    .map_err(err)?;
    let secs = report.elapsed.as_secs_f64();
    if report.mismatches.is_empty() {
        eprintln!(
            "✓ {} is deterministic: {} frames pixel-identical across independent renders ({secs:.1}s)",
            report.meta.id,
            report.checked.len()
        );
        return Ok(ExitCode::SUCCESS);
    }
    eprintln!(
        "✗ {} is NOT deterministic: {} of {} checks differ",
        report.meta.id,
        report.mismatches.len(),
        report.checked.len() + 1
    );
    for m in &report.mismatches {
        let why = match m.kind {
            "repeat" => "re-rendering the same frame later gave different pixels",
            _ => "a fresh render in a different order gave different pixels",
        };
        eprintln!("    frame {}: {why}", m.frame);
    }
    eprintln!(
        "hint: render() must depend only on its context (frame/time/props). Look for state that\n      \
         accumulates across frames, or animations/timers started outside render(). Web Workers\n      \
         follow the same rule: compute from the frame/time you send, not from earlier messages."
    );
    if let Some(dir) = save_diffs {
        eprintln!("frame pairs saved to {}", dir.display());
    }
    Ok(ExitCode::from(1))
}

/// `khepri media-frame <file> <seconds>`: writes the PNG of the frame a
/// `<video>` shows at `seconds` to stdout (exit 3 if past the end). Used by
/// the studio so previews decode exactly like renders.
fn cmd_media_frame(parser: &mut lexopt::Parser) -> Res {
    use lexopt::prelude::*;
    let mut values = Vec::new();
    while let Some(arg) = parser.next().map_err(err)? {
        match arg {
            Value(v) => values.push(v),
            other => return Err(other.unexpected().to_string()),
        }
    }
    let [file, seconds] = &values[..] else {
        return Err("usage: khepri media-frame <file> <seconds>".into());
    };
    let seconds: f64 = seconds
        .to_string_lossy()
        .parse()
        .ok()
        .filter(|s: &f64| s.is_finite() && *s >= 0.0)
        .ok_or("seconds must be a non-negative number")?;
    let ffmpeg = khepri_encode::find_ffmpeg()
        .ok_or_else(|| khepri_encode::EncodeError::NotFound.to_string())?;
    let ffprobe = khepri_encode::video::find_ffprobe(&ffmpeg)
        .ok_or("ffprobe not found (it ships with FFmpeg)")?;
    let source =
        khepri_encode::video::VideoSource::open(&ffmpeg, &ffprobe, std::path::Path::new(file))
            .map_err(err)?;
    match source.frame_at(seconds).map_err(err)? {
        khepri_encode::media::Frame::Png(png) => {
            std::io::stdout().write_all(&png).map_err(err)?;
            Ok(ExitCode::SUCCESS)
        }
        khepri_encode::media::Frame::PastEnd => Ok(ExitCode::from(3)),
    }
}

fn cmd_browser(parser: &mut lexopt::Parser) -> Res {
    use lexopt::prelude::*;
    let sub = match parser.next().map_err(err)? {
        Some(Value(v)) => v.to_string_lossy().into_owned(),
        _ => return Err("usage: khepri browser <install|path>".into()),
    };
    match sub.as_str() {
        "install" => {
            eprintln!(
                "installing chrome-headless-shell {} …",
                khepri_browser::CHROME_VERSION
            );
            let mut last_pct = u64::MAX;
            let exe = khepri_browser::install(|done, total| {
                if let Some(t) = total.filter(|t| *t > 0) {
                    let pct = done * 100 / t;
                    if pct != last_pct {
                        last_pct = pct;
                        eprint!("\r  {pct:>3}% of {} MB", t / 1_000_000);
                        let _ = std::io::stderr().flush();
                    }
                }
            })
            .map_err(|e| {
                eprintln!();
                e.to_string()
            })?;
            eprintln!("\n✓ verified (SHA-256) and installed: {}", exe.display());
            Ok(ExitCode::SUCCESS)
        }
        "path" => {
            let exe = khepri_browser::locate().map_err(err)?;
            println!("{}", exe.path.display());
            if !exe.verified {
                eprintln!("(unverified: from KHEPRI_CHROME)");
            }
            Ok(ExitCode::SUCCESS)
        }
        other => Err(format!("unknown browser command `{other}`")),
    }
}

#[cfg(test)]
mod tests {
    use super::{default_otio, parse_frames};
    use std::path::{Path, PathBuf};

    #[test]
    fn otio_defaults_next_to_the_output() {
        assert_eq!(
            default_otio(Path::new("out/v.mp4")),
            PathBuf::from("out/v.otio")
        );
        assert_eq!(
            default_otio(Path::new("frames/")),
            PathBuf::from("frames.otio")
        );
        assert_eq!(default_otio(Path::new("clip")), PathBuf::from("clip.otio"));
    }

    #[test]
    fn frames_are_inclusive() {
        assert_eq!(parse_frames("0-89").unwrap(), 0..90);
        assert_eq!(parse_frames("5-5").unwrap(), 5..6);
        assert!(parse_frames("9-3").is_err());
        assert!(parse_frames("x").is_err());
    }
}
