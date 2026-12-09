//! Hardened FFmpeg helpers for reading media (frame extraction, muxing).
//!
//! Every invocation restricts protocols to local files/pipes and demuxers to
//! plain media containers, so a malicious "video" cannot make FFmpeg open
//! other files (concat, HLS/DASH playlists) or the network.

use crate::EncodeError;
use std::path::Path;
use std::process::{Command, Stdio};

/// Demuxers allowed for media inputs.
pub const FORMAT_WHITELIST: &str = "mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,mp3,wav,ogg,flac,aac,gif,\
image2,png_pipe,jpeg_pipe,webp_pipe,apng";

/// Arguments that open one local media file safely.
#[must_use]
pub fn safe_input(path: &Path) -> Vec<String> {
    vec![
        "-protocol_whitelist".into(),
        "file,pipe".into(),
        "-format_whitelist".into(),
        FORMAT_WHITELIST.into(),
        "-i".into(),
        format!("file:{}", path.display()),
    ]
}

/// Result of extracting one video frame.
pub enum Frame {
    Png(Vec<u8>),
    /// `seconds` is past the end of the video.
    PastEnd,
}

/// Decodes the frame shown at `seconds` (CFR sources: the frame whose
/// timestamp is the closest at or after `seconds - 0.5 ms`) as PNG.
///
/// # Errors
/// FFmpeg failures (unreadable or unsupported file).
pub fn extract_frame(ffmpeg: &Path, src: &Path, seconds: f64) -> Result<Frame, EncodeError> {
    // Tiny back-off so floating error never skips to the next frame.
    let ss = (seconds - 0.0005).max(0.0);
    let mut args: Vec<String> = vec![
        "-hide_banner".into(),
        "-loglevel".into(),
        "error".into(),
        "-nostdin".into(),
        "-ss".into(),
        format!("{ss:.6}"),
    ];
    args.extend(safe_input(src));
    args.extend(
        [
            "-frames:v",
            "1",
            "-an",
            "-sn",
            "-f",
            "image2pipe",
            "-c:v",
            "png",
            "pipe:1",
        ]
        .map(String::from),
    );
    let out = Command::new(ffmpeg)
        .args(&args)
        .stdin(Stdio::null())
        .output()?;
    if !out.status.success() {
        return Err(EncodeError::Failed {
            status: out.status.to_string(),
            stderr: String::from_utf8_lossy(&out.stderr).trim().to_owned(),
        });
    }
    if out.stdout.is_empty() {
        Ok(Frame::PastEnd)
    } else {
        Ok(Frame::Png(out.stdout))
    }
}

/// Muxes an encoded video with an audio track (already loudness-processed
/// filter string applied here), copying the video stream.
///
/// # Errors
/// FFmpeg failures.
pub fn mux_audio(
    ffmpeg: &Path,
    video: &Path,
    audio: &Path,
    audio_filter: Option<&str>,
    duration: f64,
    codec: crate::Codec,
    output: &Path,
) -> Result<(), EncodeError> {
    let Some(audio_codec) = codec.audio_codec() else {
        return Err(EncodeError::Failed {
            status: "unsupported".into(),
            stderr: format!("{codec:?} cannot carry audio"),
        });
    };
    let mut args: Vec<String> = vec![
        "-hide_banner".into(),
        "-loglevel".into(),
        "error".into(),
        "-nostdin".into(),
    ];
    args.extend(safe_input(video));
    args.extend(safe_input(audio));
    args.extend(["-map", "0:v:0", "-map", "1:a:0", "-c:v", "copy"].map(String::from));
    if let Some(f) = audio_filter {
        args.push("-af".into());
        args.push(f.to_owned());
    }
    let bitrate = if audio_codec == "libopus" {
        "160k"
    } else {
        "192k"
    };
    args.extend([
        "-c:a".into(),
        audio_codec.into(),
        "-b:a".into(),
        bitrate.into(),
        "-ar".into(),
        "48000".into(),
    ]);
    args.extend(["-t".into(), format!("{duration:.6}")]);
    if matches!(codec, crate::Codec::H264) {
        args.extend(["-movflags".into(), "+faststart".into()]);
    }
    args.extend(["-y".into(), format!("file:{}", output.display())]);
    let out = Command::new(ffmpeg)
        .args(&args)
        .stdin(Stdio::null())
        .output()?;
    if out.status.success() {
        Ok(())
    } else {
        Err(EncodeError::Failed {
            status: out.status.to_string(),
            stderr: String::from_utf8_lossy(&out.stderr).trim().to_owned(),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn inputs_are_restricted() {
        let a = safe_input(Path::new("-evil.mp4")).join(" ");
        assert!(a.contains("-protocol_whitelist file,pipe"));
        assert!(a.contains("-format_whitelist"));
        assert!(!FORMAT_WHITELIST.contains("concat"));
        assert!(!FORMAT_WHITELIST.contains("hls"));
        assert!(a.ends_with("-i file:-evil.mp4"));
    }
}
