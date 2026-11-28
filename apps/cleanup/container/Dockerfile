# hapsu-cleanup job image (PyIceberg). Build context: apps/cleanup/container.
#   docker build --platform linux/amd64 -t hapsu-cleanup apps/cleanup/container
#   docker run --rm hapsu-cleanup --help
# Cloudflare Containers run linux/amd64 images. Configuration comes from the
# environment (see README.md); the token is passed at run time, never baked in.

FROM python:3.12.13-slim-bookworm AS build
COPY --from=ghcr.io/astral-sh/uv:0.11.21 /uv /usr/local/bin/uv
ENV UV_COMPILE_BYTECODE=1 UV_LINK_MODE=copy UV_PYTHON_DOWNLOADS=never
WORKDIR /app
# Dependencies first, from the lock file only, so source edits reuse this layer.
COPY pyproject.toml uv.lock ./
RUN uv sync --frozen --no-dev --no-install-project
COPY src ./src
RUN uv sync --frozen --no-dev --no-editable

FROM python:3.12.13-slim-bookworm
RUN useradd --system --uid 10001 --no-create-home hapsu
COPY --from=build /app/.venv /app/.venv
ENV PATH="/app/.venv/bin:$PATH" PYTHONUNBUFFERED=1
USER hapsu
ENTRYPOINT ["hapsu-cleanup"]
CMD ["ttl"]
