#!/bin/sh
# Builds the Khepri render worker image (see cloud/Dockerfile).
#
#   cloud/build-image.sh [--engine <path-to-linux-khepri>] [--platform linux/amd64,linux/arm64] [-t tag] [--push|--load]
#
# Without --engine, the engine of this checkout's version is downloaded from
# the GitHub release and checked against the SHA-256 shipped inside the
# published npm package @khepri-video/cli (which carries npm provenance), so
# a tampered GitHub release alone cannot change what goes into the image;
# FFmpeg is downloaded from the pinned release in packages/cli/src/ffmpeg.json
# and checked against the SHA-256 recorded there. Nothing unverified enters
# the image.
set -eu
HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(dirname "$HERE")
REPO=theaisecurityarchitect/khepri
VERSION=$(node -p "require('$ROOT/packages/cli/package.json').version")
ENGINE=""
PLATFORM=linux/$(uname -m | sed 's/x86_64/amd64/; s/aarch64/arm64/')
TAG="khepri-worker:$VERSION"
OUTPUT=--load
while [ $# -gt 0 ]; do
  case $1 in
    --engine) ENGINE=$2; shift 2 ;;
    --platform) PLATFORM=$2; shift 2 ;;
    -t) TAG=$2; shift 2 ;;
    --push|--load) OUTPUT=$1; shift ;;
    *) echo "unknown argument $1" >&2; exit 2 ;;
  esac
done

sha() { if command -v sha256sum >/dev/null; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi; }
fetch() { # url sha dest
  curl -fsSL "$1" | gunzip > "$3.tmp"
  got=$(sha "$3.tmp")
  [ "$got" = "$2" ] || { echo "checksum mismatch for $1: $got" >&2; rm -f "$3.tmp"; exit 1; }
  mv "$3.tmp" "$3"
}

rm -rf "$HERE/dist"
SUMS=""
if [ -z "$ENGINE" ]; then
  tmp=$(mktemp -d)
  # Install without scripts and verify the registry signatures and provenance
  # attestations before trusting the checksums inside.
  (cd "$tmp" && npm init -y >/dev/null && npm install --ignore-scripts --no-audit --no-fund --silent "@khepri-video/cli@$VERSION" \
    && npm audit signatures >&2)
  SUMS=$(cat "$tmp/node_modules/@khepri-video/cli/dist/engine-checksums.json")
  rm -rf "$tmp"
fi
FF_RELEASE=$(node -p "require('$ROOT/packages/cli/src/ffmpeg.json').release")
for platform in $(echo "$PLATFORM" | tr ',' ' '); do
  arch=${platform#linux/}
  case $arch in
    amd64) target=x86_64-unknown-linux-gnu ;;
    arm64) target=aarch64-unknown-linux-gnu ;;
    *) echo "unsupported platform $platform" >&2; exit 2 ;;
  esac
  mkdir -p "$HERE/dist/$arch"
  if [ -n "$ENGINE" ]; then
    [ "$(echo "$PLATFORM" | tr ',' '\n' | wc -l)" -eq 1 ] || { echo "--engine only works with one platform" >&2; exit 2; }
    cp "$ENGINE" "$HERE/dist/$arch/khepri"
  else
    want=$(echo "$SUMS" | node -e "process.stdout.write(JSON.parse(require('fs').readFileSync(0))['$target'])")
    fetch "https://github.com/$REPO/releases/download/v$VERSION/khepri-engine-$target.gz" "$want" "$HERE/dist/$arch/khepri"
  fi
  for tool in ffmpeg ffprobe; do
    want=$(node -p "require('$ROOT/packages/cli/src/ffmpeg.json').checksums['$target'].$tool")
    fetch "https://github.com/$REPO/releases/download/$FF_RELEASE/$tool-$target.gz" "$want" "$HERE/dist/$arch/$tool"
  done
done

docker buildx build --platform "$PLATFORM" -t "$TAG" $OUTPUT "$HERE"
echo "built $TAG ($PLATFORM)"
