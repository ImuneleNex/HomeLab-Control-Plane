# ─────────────────────────────────────────────────────────────
# HomeLab Control Plane — Rust agent image (optional; usually
# run on each managed host directly as a single binary — that
# is the whole point of the Rust port: no Node.js runtime needed).
#
# Build from the REPO ROOT (the crate lives in a workspace):
#   docker build -f rust/agent/Dockerfile -t homelab-agent-rust .
#
# Run:
#   docker run -d --restart unless-stopped \
#     -e AGENT_SERVER_URL=http://<control-plane>:8080 \
#     -e AGENT_TOKEN=<token from the UI> \
#     homelab-agent-rust
#
# SMART collection is off in the image (no smartmontools installed) —
# same trade-off as the Node agent's Dockerfile.
# ─────────────────────────────────────────────────────────────

FROM rust:1-slim-bookworm AS build
WORKDIR /src

# Dependency-cache layer: manifests first with dummy sources, then real ones.
COPY rust/Cargo.toml rust/Cargo.lock ./
COPY rust/agent/Cargo.toml ./agent/
COPY rust/scan/Cargo.toml ./scan/
RUN mkdir -p agent/src scan/src \
    && echo 'fn main() {}' > agent/src/main.rs \
    && echo 'fn main() {}' > scan/src/main.rs \
    && cargo build --release --locked -p homelab-agent

COPY rust/agent/src ./agent/src
RUN cargo build --release --locked -p homelab-agent

# ─────────────────────────────────────────────────────────────

FROM debian:bookworm-slim AS runtime
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/*

COPY --from=build /src/target/release/homelab-agent /usr/local/bin/homelab-agent

USER 65534:65534
ENTRYPOINT ["homelab-agent"]
