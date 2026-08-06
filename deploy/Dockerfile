# Envio indexer image.
#
# Build context is `indexers/envio/` (see docker-compose.yml), not the repo
# root, so the image carries only what the indexer needs.
#
# Built ON THE SERVER rather than pushed from a laptop, deliberately: the envio
# CLI ships a native binary, and an image built on an arm64 Mac will not run on
# an x86_64 Hetzner box. Building where it runs sidesteps cross-arch entirely.

FROM node:22-slim

# ca-certificates is REQUIRED, not hygiene. The envio CLI is a native Rust
# binary and its HyperSync client verifies TLS against the SYSTEM trust store,
# which node:*-slim does not ship — Node's own bundled CAs do not help it.
# Without this the indexer starts cleanly, creates all 34 tables, and then
# loops forever on:
#
#   failed to get height from server ... invalid peer certificate: UnknownIssuer
#
# with progress_block stuck at -1 and zero events. It looks like a network or
# token problem and is neither.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates \
 && update-ca-certificates \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Install deps first so a handler edit does not re-download the toolchain.
#
# Full install, dev dependencies included, on purpose: `envio codegen` and
# `envio start` both need typescript from devDependencies to compile the
# handlers. `--omit=dev` produces an image that builds clean and then dies at
# start time looking for tsc.
COPY package.json package-lock.json ./
RUN npm ci && npm cache clean --force

# Everything `envio codegen` reads. `handlers: src/handlers` in config.yaml
# points at the DIRECTORY — with a file path envio registers zero handlers and
# exits without indexing anything, so the whole src/ tree ships as-is.
COPY config.yaml schema.graphql tsconfig.json envio-env.d.ts ./
COPY src ./src

# Codegen at build time, not start time: it is deterministic given these files,
# and doing it here means a restart loop cannot half-generate types.
RUN npx envio codegen

# No TUI in a container — it renders escape codes into the log driver forever.
ENV ENVIO_TUI=false
ENV TUI_OFF=true

# Prometheus metrics + health, consumed by the healthcheck in compose.
EXPOSE 8080

CMD ["npx", "envio", "start"]
