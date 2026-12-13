# syntax=docker/dockerfile:1

###############################################################################
# Scanner Map - everything in one image (Node + Python + FFmpeg)
#
# bot.js (Node) runs transcribe.py / tone_detect.py (Python), so both runtimes
# live here. Local transcription runs on the CPU out of the box. For an NVIDIA
# GPU, build with --build-arg TORCH_VARIANT=cu124 (or cu121/cu118) and see the
# GPU notes in docker-compose.yml.
#
# Everything worth keeping (settings, database, API keys) is in /app/data;
# audio in /app/audio; downloaded Whisper models in /app/models.
###############################################################################

FROM node:20-bookworm-slim

# Inside the container the ports are fixed; pick host ports in
# docker-compose.yml. (Environment variables win over .env.)
ENV NODE_ENV=production \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    SCANNER_MAP_DOCKER=1 \
    WEBSERVER_PORT=8080 \
    BOT_PORT=3306

RUN apt-get update && apt-get install -y --no-install-recommends \
        python3 \
        python3-venv \
        ffmpeg \
        ca-certificates \
        curl \
        tini \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# ---- Node dependencies (cached layer) ----
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

# ---- Python dependencies (cached layer) ----
# faster-whisper runs without PyTorch, so the CPU image skips it (saves
# about 1 GB). A CUDA build installs PyTorch for the CUDA/cuDNN libraries.
ARG TORCH_VARIANT=cpu
COPY requirements.txt ./
RUN python3 -m venv /opt/venv \
    && /opt/venv/bin/pip install --upgrade pip \
    && if [ "$TORCH_VARIANT" != "cpu" ]; then \
         /opt/venv/bin/pip install torch --index-url "https://download.pytorch.org/whl/$TORCH_VARIANT" ; \
       fi \
    && /opt/venv/bin/pip install -r requirements.txt
ENV PATH="/opt/venv/bin:$PATH" \
    PYTHON_COMMAND=python3

# ---- Application code ----
COPY . .

# A Windows checkout may have CRLF line endings, which break shell scripts.
RUN sed -i 's/\r$//' docker-entrypoint.sh && chmod +x docker-entrypoint.sh \
    && mkdir -p audio data logs models

EXPOSE 8080 3306

# Healthy = the map answers and, once setup is done, call intake answers too.
HEALTHCHECK --interval=30s --timeout=10s --start-period=60s --retries=5 \
  CMD ["node", "/app/healthcheck.js"]

# tini is PID 1: reaps the python/ffmpeg children, and -g passes "docker stop"
# on to node through the entrypoint's restart loop.
ENTRYPOINT ["/usr/bin/tini", "-g", "--", "/app/docker-entrypoint.sh"]
CMD ["node", "start.js"]
