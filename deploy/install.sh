#!/usr/bin/env bash
# Installs a package made by scripts/package-server.sh on this machine.
# Needs only Docker (with the compose plugin). Run from the package directory:
#
#   ./install.sh
#
# Optional environment:
#   PORT=3000              port to publish the API on
#   ADMIN_TOKEN=...        protect the admin panel
#   VOLUME_PREFIX=gamefaqs prefix for volume and container names
#
# Safe to re-run: it refuses to overwrite a data volume that already holds a
# database unless FORCE=1 is set.
set -euo pipefail
cd "$(dirname "$0")"

PORT="${PORT:-3000}"
export PORT
export VOLUME_PREFIX="${VOLUME_PREFIX:-gamefaqs}"
# shellcheck disable=SC1091
source ./package.env            # OLLAMA_VERSION, EMBEDDING_MODEL, MODEL_DIGEST
export OLLAMA_VERSION EMBEDDING_MODEL

DATA_VOL="${VOLUME_PREFIX}-data"
MODEL_VOL="${VOLUME_PREFIX}-ollama-models"

command -v docker >/dev/null || { echo "docker is not installed" >&2; exit 1; }
docker compose version >/dev/null 2>&1 || { echo "the docker compose plugin is not installed" >&2; exit 1; }

echo "==> Verifying package files"
sha256sum -c SHA256SUMS

if docker run --rm -v "$DATA_VOL":/d alpine test -e /d/gamefaqs.db 2>/dev/null && [ "${FORCE:-0}" != "1" ]; then
  echo "Volume $DATA_VOL already holds a database. Re-run with FORCE=1 to replace it." >&2
  exit 1
fi

echo "==> Loading images"
docker load -i images.tar

echo "==> Restoring the embedding model into $MODEL_VOL"
docker volume create "$MODEL_VOL" >/dev/null
docker run --rm -i -v "$MODEL_VOL":/m alpine sh -c 'rm -rf /m/* && tar -C /m -xf -' < ollama-models.tar

echo "==> Restoring database and search index into $DATA_VOL (about 28 GB, takes a few minutes)"
docker volume create "$DATA_VOL" >/dev/null
docker run --rm -v "$DATA_VOL":/d alpine sh -c 'rm -f /d/gamefaqs.db*'
if [ -f data.tar.zst ]; then
  command -v zstd >/dev/null || { echo "this package is zstd-compressed; install zstd first" >&2; exit 1; }
  zstd -dc data.tar.zst | docker run --rm -i -v "$DATA_VOL":/d alpine tar -C /d -xf -
else
  docker run --rm -i -v "$DATA_VOL":/d alpine tar -C /d -xf - < data.tar
fi

echo "==> Starting"
docker compose -f docker-compose.server.yml -p "$VOLUME_PREFIX" up -d

echo "==> Waiting for the server"
for _ in $(seq 1 90); do
  if curl -fsS "http://localhost:${PORT}/api/health/stats" 2>/dev/null | grep -q '"initialized":true'; then break; fi
  sleep 2
done
# The embedding check runs in the background just after startup.
STATUS=""
for _ in $(seq 1 60); do
  STATUS=$(curl -fsS "http://localhost:${PORT}/api/health/stats" 2>/dev/null | sed -n 's/.*"embedding_check":{[^}]*"status":"\([a-z]*\)".*/\1/p')
  [ -n "$STATUS" ] && break
  sleep 2
done

echo
case "$STATUS" in
  ok)
    echo "Installed. API: http://localhost:${PORT}   docs: http://localhost:${PORT}/api-docs"
    echo "Embedding check: ok (the model on this machine matches the packaged index)."
    ;;
  drift)
    echo "Installed, but the embedding check reports DRIFT: the model on this machine does not" >&2
    echo "produce the vectors in the packaged index, so search quality is degraded." >&2
    echo "Expected model digest: ${MODEL_DIGEST}" >&2
    exit 2
    ;;
  *)
    echo "Server started but the embedding check did not report (status: '${STATUS:-none}')." >&2
    echo "Check: docker compose -f docker-compose.server.yml -p ${VOLUME_PREFIX} logs" >&2
    exit 2
    ;;
esac
