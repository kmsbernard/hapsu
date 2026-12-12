# hapsu-jobs job image (PyIceberg + bundled Node stager for remote PostHog and Mixpanel history import).
# Build context: apps/jobs/container (run `pnpm --filter @hapsu/jobs build:stage` first).
#   docker build --platform linux/amd64 -t hapsu-jobs apps/jobs/container
#   docker run --rm hapsu-jobs --help
# Cloudflare Containers run linux/amd64 images. Configuration comes from the
# environment (see README.md); tokens are passed at run time, never baked in.

FROM node:24.23.0-bookworm-slim AS nodebin

FROM python:3.12.13-slim-bookworm AS build
COPY --from=ghcr.io/astral-sh/uv:0.11.21 /uv /usr/local/bin/uv
ENV UV_COMPILE_BYTECODE=1 UV_LINK_MODE=copy UV_PYTHON_DOWNLOADS=never
WORKDIR /app
# Dependencies first, from the lock file only, so source edits reuse this layer.
COPY pyproject.toml uv.lock ./
RUN uv sync --frozen --no-dev --no-install-project
COPY src/hapsu_jobs ./src/hapsu_jobs
RUN uv sync --frozen --no-dev --no-editable

FROM python:3.12.13-slim-bookworm
RUN useradd --system --uid 10001 --no-create-home hapsu
COPY --from=build /app/.venv /app/.venv
COPY --from=nodebin /usr/local/bin/node /usr/local/bin/node
COPY stage/stage.mjs /app/stage/stage.mjs
ENV PATH="/app/.venv/bin:$PATH" PYTHONUNBUFFERED=1 TMPDIR=/tmp HOME=/tmp
USER hapsu
ENTRYPOINT ["hapsu-jobs"]
CMD ["ttl"]
