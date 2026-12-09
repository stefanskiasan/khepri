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
        -o, --output <FILE>     Output file            [default: out.mp4]
            --props <JSON>      Props as JSON (validated by the composition schema)
            --frames <A-B>      Only render frames A..=B
            --crf <N>           Quality, lower is better [default: 18]
        -v, --verbose           Show page console output
    browser install       Download the pinned, hash-verified chrome-headless-shell
    browser path          Print the browser Khepri will use

    verify, capture, studio, check    (planned)

OPTIONS:
    -h, --help       Print help
    -V, --version    Print version

Most users run `npx khepri render video.ts` (the npm CLI bundles TypeScript
and calls this engine).
";

type Res = Result<(), String>;

fn main() -> ExitCode {
    match run() {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("khepri: {e}");
            ExitCode::FAILURE
        }
    }
}

fn run() -> Res {
    use lexopt::prelude::*;
    let mut parser = lexopt::Parser::from_env();
    let Some(arg) = parser.next().map_err(|e| e.to_string())? else {
        print!("{HELP}");
        return Ok(());
    };
    match arg {
        Short('h') | Long("help") => {
            print!("{HELP}");
            Ok(())
        }
        Short('V') | Long("version") => {
            println!("khepri {VERSION}");
            Ok(())
        }
        Value(cmd) => match cmd.to_string_lossy().as_ref() {
            "help" => {
                print!("{HELP}");
                Ok(())
            }
            "render" => cmd_render(&mut parser),
            "browser" => cmd_browser(&mut parser),
            c @ ("verify" | "capture" | "studio" | "check") => {
                Err(format!("`{c}` is not implemented yet"))
            }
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

fn cmd_render(parser: &mut lexopt::Parser) -> Res {
    use lexopt::prelude::*;
    let mut bundle: Option<PathBuf> = None;
    let mut output = PathBuf::from("out.mp4");
    let mut props = None;
    let mut frames = None;
    let mut crf: u8 = 18;
    let mut verbose = false;
    while let Some(arg) = parser.next().map_err(|e| e.to_string())? {
        match arg {
            Short('o') | Long("output") => {
                output = parser.value().map_err(|e| e.to_string())?.into();
            }
            Long("props") => {
                let raw = parser.value().map_err(|e| e.to_string())?;
                let raw = raw.to_string_lossy();
                props = Some(
                    serde_json::from_str::<serde_json::Value>(&raw)
                        .map_err(|e| format!("--props is not valid JSON: {e}"))?,
                );
            }
            Long("frames") => {
                frames = Some(parse_frames(
                    &parser.value().map_err(|e| e.to_string())?.to_string_lossy(),
                )?);
            }
            Long("crf") => {
                crf = parser
                    .value()
                    .map_err(|e| e.to_string())?
                    .to_string_lossy()
                    .parse()
                    .ok()
                    .filter(|c| *c <= 51)
                    .ok_or("--crf must be 0-51")?;
            }
            Short('v') | Long("verbose") => verbose = true,
            Value(v) if bundle.is_none() => bundle = Some(v.into()),
            other => return Err(other.unexpected().to_string()),
        }
    }
    let bundle = bundle.ok_or("render needs a bundle directory (see `khepri --help`)")?;

    let exe = khepri_browser::locate().map_err(|e| e.to_string())?;
    if !exe.verified {
        eprintln!(
            "khepri: warning: using an unverified browser from KHEPRI_CHROME ({})",
            exe.path.display()
        );
    }
    let ffmpeg = khepri_encode::find_ffmpeg()
        .ok_or_else(|| khepri_encode::EncodeError::NotFound.to_string())?;

    let opts = khepri_render::RenderOptions {
        bundle,
        output: output.clone(),
        chrome: exe.path,
        ffmpeg,
        props,
        frames,
        crf,
        verbose,
    };
    let mut last = std::time::Instant::now();
    let report = khepri_render::render(&opts, |done, total| {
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
        "✓ {} → {} ({}x{}, {} frames @ {} fps) in {secs:.1}s ({fps:.1} frames/s)",
        report.meta.id,
        output.display(),
        report.meta.width,
        report.meta.height,
        report.frames,
        report.meta.fps.as_rational(),
    );
    if !report.blocked_requests.is_empty() {
        eprintln!(
            "⚠ blocked {} network request(s) (rendering is offline by design):",
            report.blocked_requests.len()
        );
        for u in report.blocked_requests.iter().take(10) {
            eprintln!("    {u}");
        }
    }
    Ok(())
}

fn cmd_browser(parser: &mut lexopt::Parser) -> Res {
    use lexopt::prelude::*;
    let sub = match parser.next().map_err(|e| e.to_string())? {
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
            Ok(())
        }
        "path" => {
            let exe = khepri_browser::locate().map_err(|e| e.to_string())?;
            println!("{}", exe.path.display());
            if !exe.verified {
                eprintln!("(unverified: from KHEPRI_CHROME)");
            }
            Ok(())
        }
        other => Err(format!("unknown browser command `{other}`")),
    }
}

#[cfg(test)]
mod tests {
    use super::parse_frames;

    #[test]
    fn frames_are_inclusive() {
        assert_eq!(parse_frames("0-89").unwrap(), 0..90);
        assert_eq!(parse_frames("5-5").unwrap(), 5..6);
        assert!(parse_frames("9-3").is_err());
        assert!(parse_frames("x").is_err());
    }
}
