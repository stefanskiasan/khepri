//! `khepri` — command line entry point.
//!
//! M0: only `--version` and `help`. Subcommands land in M1+ (see
//! `docs/ARCHITEKTUR.md`, section 5).

use std::process::ExitCode;

const VERSION: &str = env!("CARGO_PKG_VERSION");

const HELP: &str = "\
khepri — deterministic, secure-by-default programmatic video

USAGE:
    khepri <COMMAND>

COMMANDS:
    render     Render a composition to a video file      (planned: M1)
    verify     Prove frames are reproducible             (planned: M2)
    capture    Record a website through a CDP browser    (planned)
    studio     Start the local studio                    (planned: M4)
    check      Lint layout, safe areas and determinism   (planned: M6)

OPTIONS:
    -h, --help       Print help
    -V, --version    Print version
";

fn main() -> ExitCode {
    let arg = std::env::args().nth(1);
    match arg.as_deref() {
        None | Some("-h" | "--help" | "help") => {
            print!("{HELP}");
            ExitCode::SUCCESS
        }
        Some("-V" | "--version") => {
            println!("khepri {VERSION}");
            ExitCode::SUCCESS
        }
        Some(cmd @ ("render" | "verify" | "capture" | "studio" | "check")) => {
            eprintln!("khepri: `{cmd}` is not implemented yet");
            ExitCode::from(2)
        }
        Some(other) => {
            eprintln!("khepri: unknown command `{other}`\n\n{HELP}");
            ExitCode::from(2)
        }
    }
}
