# Articulate speech service: phone recognition, articulatory inversion, CHIMERA target renders.
# Build context: repository root (needs web/ for the CHIMERA CLI).
FROM rust:1.89-bookworm AS chimera
WORKDIR /src
COPY web/Cargo.toml web/Cargo.lock ./
COPY web/crates ./crates
COPY web/public/data ./public/data
RUN cargo build --release -p chimera-cli

FROM python:3.11-slim-bookworm
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg espeak-ng && rm -rf /var/lib/apt/lists/*
ARG TORCH_INDEX=https://download.pytorch.org/whl/cpu
RUN pip install --no-cache-dir torch torchaudio --index-url ${TORCH_INDEX}
COPY phonix/requirements.txt /app/requirements.txt
RUN pip install --no-cache-dir -r /app/requirements.txt
COPY --from=chimera /src/target/release/chimera /usr/local/bin/chimera
COPY web/public/data /opt/chimera/public/data
COPY phonix/app /app/app
COPY phonix/models /app/models
WORKDIR /app
ENV CHIMERA_BIN=/usr/local/bin/chimera CHIMERA_CWD=/opt/chimera PHONIX_CACHE=/data/cache PHONIX_EMA_DIR=/app/models/ema_hprc \
    HF_HOME=/data/hf PYTHONUNBUFFERED=1
VOLUME /data
EXPOSE 8000
CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8000"]
