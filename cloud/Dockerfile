# Khepri render worker for Kubernetes (`khepri cloud render`).
#
# Build with cloud/build-image.sh, which places SHA-256-verified binaries in
# cloud/dist/<arch>/ (the engine from the release or a local build, and
# Khepri's pinned static FFmpeg). The pinned headless browser is installed
# and verified by the engine itself.
#
# Runtime hardening comes from the pod spec that `khepri cloud render`
# creates: non-root, read-only root filesystem, no capabilities,
# no privilege escalation, and the seccomp profile cloud/seccomp-khepri.json
# (Docker's default plus the three syscalls Chrome's sandbox needs). Chrome's
# own sandbox stays on.

# debian:trixie-slim, pinned by digest (update deliberately).
FROM debian:trixie-slim@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0

# Shared libraries chrome-headless-shell needs, and fonts for fallback text.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates \
      libnss3 libnspr4 libatk1.0-0t64 libatk-bridge2.0-0t64 libcups2t64 libdrm2 libxkbcommon0 \
      libxcomposite1 libxdamage1 libxfixes3 libxrandr2 libgbm1 libasound2t64 libpango-1.0-0 \
      libcairo2 libexpat1 libdbus-1-3 fonts-liberation \
 && rm -rf /var/lib/apt/lists/*

RUN useradd --create-home --uid 10001 --shell /usr/sbin/nologin khepri

ARG TARGETARCH
COPY --chmod=0555 dist/${TARGETARCH}/khepri dist/${TARGETARCH}/ffmpeg dist/${TARGETARCH}/ffprobe /opt/khepri/
RUN mkdir /opt/khepri-cache && chown 10001:10001 /opt/khepri-cache

ENV KHEPRI_FFMPEG=/opt/khepri/ffmpeg \
    KHEPRI_FFPROBE=/opt/khepri/ffprobe \
    KHEPRI_CACHE_DIR=/opt/khepri-cache
USER 10001:10001
# Downloads chrome-headless-shell and checks it against the SHA-256 pinned in the engine.
RUN /opt/khepri/khepri browser install >/dev/null && /opt/khepri/khepri browser path

WORKDIR /tmp
# The pod stays idle until `khepri cloud render` streams a bundle in, renders
# one segment and copies it out; the deadline ends forgotten pods.
CMD ["sleep", "3600"]
