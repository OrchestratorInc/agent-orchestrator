# ghcr.io/orchestratorinc/ao: the standalone `ao` CLI in a container, for
# Orchestrator Cloud, remote hosts and CI. It holds the CLI only (no desktop
# app, no tmux, no agent CLIs), so it does not run sessions on its own machine.
#
#   docker run --rm -e AO_API_KEY ghcr.io/orchestratorinc/ao cloud --help
#
# Sign-in state lives in /home/nonroot/.ao; mount a volume there to keep it.
#
# Build context: a directory holding the release's Linux binaries at
# linux_amd64/ao and linux_arm64/ao (the `ao` from
# ao_<version>_linux_x64.tar.gz and ao_<version>_linux_arm64.tar.gz). There are
# no RUN steps, so a multi-platform build needs no emulation:
#
#   docker buildx build --platform linux/amd64,linux/arm64 \
#     -f scripts/cli-release/Dockerfile --build-arg VERSION=<version> <context>
#
# The base is distroless static (CA certificates, tzdata, a nonroot user, no
# shell), pinned by digest so a rebuild of the same release is the same image.
FROM gcr.io/distroless/static-debian13:nonroot@sha256:8ce6dd87e9823c5b48dcfb2c8604714ccb351ce59607327bcc4957448da279b5

ARG TARGETARCH
ARG VERSION=dev

LABEL org.opencontainers.image.title="ao" \
      org.opencontainers.image.description="Orchestrator CLI for Orchestrator Cloud, remote hosts and CI" \
      org.opencontainers.image.source="https://github.com/OrchestratorInc/agent-orchestrator" \
      org.opencontainers.image.url="https://orchestrator.inc/" \
      org.opencontainers.image.licenses="Apache-2.0" \
      org.opencontainers.image.version="${VERSION}"

COPY linux_${TARGETARCH}/ao /usr/local/bin/ao

ENV HOME=/home/nonroot
WORKDIR /home/nonroot
USER 65532:65532
ENTRYPOINT ["/usr/local/bin/ao"]
CMD ["--help"]
