# Articulate web: CHIMERA (Rust -> WebAssembly) + the Articulate page, served by Caddy.
FROM rust:1.89-bookworm AS build
RUN rustup target add wasm32-unknown-unknown \
 && apt-get update && apt-get install -y --no-install-recommends unzip && rm -rf /var/lib/apt/lists/* \
 && curl -fsSL https://bun.sh/install | bash
ENV PATH="/root/.bun/bin:${PATH}"
WORKDIR /src
COPY . .
RUN bun install --frozen-lockfile || bun install
RUN bun run build

FROM caddy:2-alpine
COPY --from=build /src/dist /srv
COPY Caddyfile /etc/caddy/Caddyfile
EXPOSE 80
