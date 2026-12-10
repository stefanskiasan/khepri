#!/bin/sh
# Builds the static, pinned FFmpeg + ffprobe that Khepri downloads on first use.
#
#   scripts/build-ffmpeg.sh <out-dir>
#
# Runs on macOS (Xcode command line tools) and on Alpine Linux (musl, fully
# static). With CROSS=x86_64-w64-mingw32 it cross-compiles static Windows
# .exe files (on Debian/Ubuntu with mingw-w64 and libz-mingw-w64-dev).
# Sources are pinned: FFmpeg by SHA-256, x264 and libvpx by git commit. The
# result is GPL-2.0-or-later (because of x264); the sources and this script
# are published next to the binaries.
#
# Only what Khepri needs beyond FFmpeg's native codecs: libx264 (H.264) and
# libvpx (VP9 with alpha). No network protocols, no capture devices (only the
# lavfi test source), no autodetected
# system libraries except zlib (PNG).
set -eu

FFMPEG_VERSION=9.1
FFMPEG_SHA256=1a4d394ae63d190a526cd052eb4415c156b5c5e2df37efab41a7de0b8fde2433
X264_COMMIT=b35605ace3ddf7c1a5d67a2eb553f034aef41d55   # branch "stable"
LIBVPX_COMMIT=82615ff0733cd4063838c352bc2e2ab225f37ade # tag v1.17.0

SCRIPT=$(cd "$(dirname "$0")" && pwd)/$(basename "$0")
OUT=$(mkdir -p "$1" && cd "$1" && pwd)
WORK=${WORK:-$(mktemp -d)}
PREFIX=$WORK/prefix
JOBS=$(getconf _NPROCESSORS_ONLN 2>/dev/null || sysctl -n hw.ncpu)
mkdir -p "$PREFIX" "$OUT/sources"
cd "$WORK"

CROSS=${CROSS:-}
EXE=""
[ -n "$CROSS" ] && EXE=.exe

sha256() { if command -v sha256sum >/dev/null; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi; }

# ---- sources ---------------------------------------------------------------
curl -fsSLo ffmpeg.tar.xz "https://ffmpeg.org/releases/ffmpeg-$FFMPEG_VERSION.tar.xz"
got=$(sha256 ffmpeg.tar.xz)
[ "$got" = "$FFMPEG_SHA256" ] || { echo "ffmpeg source hash mismatch: $got" >&2; exit 1; }
git clone -q https://code.videolan.org/videolan/x264.git x264
git -C x264 checkout -q "$X264_COMMIT"
git clone -q https://chromium.googlesource.com/webm/libvpx libvpx
git -C libvpx checkout -q "$LIBVPX_COMMIT"
tar xf ffmpeg.tar.xz

# Corresponding source for the GPL: exactly what was built.
cp ffmpeg.tar.xz "$OUT/sources/ffmpeg-$FFMPEG_VERSION.tar.xz"
git -C x264 archive --format=tar.gz --prefix="x264-$X264_COMMIT/" -o "$OUT/sources/x264-$X264_COMMIT.tar.gz" HEAD
git -C libvpx archive --format=tar.gz --prefix="libvpx-$LIBVPX_COMMIT/" -o "$OUT/sources/libvpx-$LIBVPX_COMMIT.tar.gz" HEAD
cp "$SCRIPT" "$OUT/sources/build-ffmpeg.sh"

# ---- x264 ------------------------------------------------------------------
x264_cross=""
[ -n "$CROSS" ] && x264_cross="--host=$CROSS --cross-prefix=$CROSS-"
# shellcheck disable=SC2086
(cd x264 && ./configure --prefix="$PREFIX" $x264_cross --enable-static --enable-pic --disable-cli \
  --disable-opencl --disable-lavf --disable-swscale --disable-ffms --disable-gpac --disable-lsmash \
  && make -j"$JOBS" && make install-lib-static)

# ---- libvpx ----------------------------------------------------------------
vpx_cross="--enable-pic"
[ -n "$CROSS" ] && vpx_cross="--target=x86_64-win64-gcc"
# shellcheck disable=SC2086
(cd libvpx && CROSS=${CROSS:+$CROSS-} ./configure --prefix="$PREFIX" $vpx_cross --enable-static --disable-shared \
  --disable-examples --disable-tools --disable-docs --disable-unit-tests \
  --enable-vp9-highbitdepth --enable-vp8 --enable-vp9 \
  && make -j"$JOBS" && make install)

# ---- FFmpeg ----------------------------------------------------------------
extra_ld=""
ff_cross=""
[ "$(uname)" = Linux ] && extra_ld="-static"
if [ -n "$CROSS" ]; then
  ff_cross="--arch=x86_64 --target-os=mingw32 --cross-prefix=$CROSS- --pkg-config=pkg-config --enable-w32threads"
  # Only our prefix: never pick up the build machine's (Linux) libraries.
  export PKG_CONFIG_LIBDIR="$PREFIX/lib/pkgconfig"
fi
# shellcheck disable=SC2086
(cd "ffmpeg-$FFMPEG_VERSION" && PKG_CONFIG_PATH="$PREFIX/lib/pkgconfig" ./configure \
  --prefix="$PREFIX" $ff_cross \
  --pkg-config-flags=--static \
  --extra-cflags="-I$PREFIX/include" \
  --extra-ldflags="-L$PREFIX/lib $extra_ld" \
  --enable-gpl --enable-version3 \
  --enable-static --disable-shared \
  --disable-autodetect --enable-zlib \
  --enable-libx264 --enable-libvpx \
  --disable-network --disable-indevs --enable-indev=lavfi --disable-outdevs --disable-ffplay \
  --disable-doc --disable-debug \
  && make -j"$JOBS")

cp "ffmpeg-$FFMPEG_VERSION/ffmpeg$EXE" "ffmpeg-$FFMPEG_VERSION/ffprobe$EXE" "$OUT/"
${CROSS:+$CROSS-}strip "$OUT/ffmpeg$EXE" "$OUT/ffprobe$EXE" 2>/dev/null || true
cp "ffmpeg-$FFMPEG_VERSION/COPYING.GPLv3" "$OUT/sources/COPYING.GPLv3" 2>/dev/null || cp "ffmpeg-$FFMPEG_VERSION/COPYING.GPLv2" "$OUT/sources/"
if [ -z "$CROSS" ]; then
  "$OUT/ffmpeg" -hide_banner -version | head -3
  "$OUT/ffmpeg" -hide_banner -encoders 2>/dev/null | grep -E 'libx264 |libvpx-vp9|prores_ks|gif|png ' >&2
fi
