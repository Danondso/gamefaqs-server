#!/usr/bin/env bash
# Packages this machine's GameFAQs server so it can run on another machine
# that has no GPU and no LLM: the database, the search index, the exact
# embedding model the index was built with, and the container images.
#
#   scripts/package-server.sh [output-dir]      (default: ./gamefaqs-package)
#
# The target machine needs only Docker; copy the output directory over and run
# ./install.sh there. Nothing is re-embedded or re-indexed on the target.
#
# The live server is stopped while the database is copied (a few minutes) so
# the copy is consistent, then started again. Set KEEP_RUNNING=1 to copy
# without stopping it (only safe if nothing is writing bookmarks or notes).
#
# Needs about 30 GB free in the output directory (less with zstd installed).
set -euo pipefail
cd "$(dirname "$0")/.."

OUT="${1:-./gamefaqs-package}"
DATA_VOL="${DATA_VOL:-gamefaqs-server_gamefaqs-data}"
SERVER_IMAGE="${SERVER_IMAGE:-gamefaqs-server-gamefaqs-server:latest}"
MCP_IMAGE="${MCP_IMAGE:-gamefaqs-mcp:latest}"
STAGE_VOL="gamefaqs-package-ollama-models"
STAGE_CTR="gamefaqs-package-ollama"

mkdir -p "$OUT"
OUT="$(cd "$OUT" && pwd)"

echo "==> Reading index metadata"
META=$(docker run --rm -v "$DATA_VOL":/d:ro alpine cat /d/gamefaqs.db.vec.meta.json)
MODEL=$(printf '%s' "$META" | sed -n 's/.*"model": *"\([^"]*\)".*/\1/p')
DIGEST=$(printf '%s' "$META" | sed -n 's/.*"digest": *"\([^"]*\)".*/\1/p')
[ -n "$MODEL" ] && [ -n "$DIGEST" ] || { echo "could not read model/digest from gamefaqs.db.vec.meta.json" >&2; exit 1; }
OLLAMA_VERSION="${OLLAMA_VERSION:-$(ollama --version 2>/dev/null | sed -n 's/.*version is \([0-9.]*\).*/\1/p')}"
[ -n "$OLLAMA_VERSION" ] || { echo "set OLLAMA_VERSION (the Ollama version the index was embedded with)" >&2; exit 1; }
echo "    model $MODEL  digest ${DIGEST:0:12}  ollama $OLLAMA_VERSION"

echo "==> Fetching the embedding model into a clean Ollama volume"
docker rm -f "$STAGE_CTR" >/dev/null 2>&1 || true
docker volume rm "$STAGE_VOL" >/dev/null 2>&1 || true
docker run -d --name "$STAGE_CTR" -v "$STAGE_VOL":/root/.ollama "ollama/ollama:${OLLAMA_VERSION}" >/dev/null
trap 'docker rm -f "$STAGE_CTR" >/dev/null 2>&1 || true; docker volume rm "$STAGE_VOL" >/dev/null 2>&1 || true' EXIT
for _ in $(seq 1 30); do docker exec "$STAGE_CTR" ollama list >/dev/null 2>&1 && break; sleep 1; done
docker exec "$STAGE_CTR" ollama pull "$MODEL" >/dev/null
GOT=$(docker exec "$STAGE_CTR" ollama list | awk -v m="$MODEL" 'NR>1 && ($1==m || $1==m":latest") {print $2}')
if [ -z "$GOT" ] || [ "${DIGEST#"$GOT"}" = "$DIGEST" ]; then
  echo "The registry now serves $MODEL as ${GOT:-nothing}, but the index was embedded with ${DIGEST:0:12}." >&2
  echo "Packaging it would ship a model that does not match the index. Re-embed first (npm run reembed)." >&2
  exit 1
fi
docker stop "$STAGE_CTR" >/dev/null
docker run --rm -v "$STAGE_VOL":/m:ro alpine tar -C /m -cf - . > "$OUT/ollama-models.tar"

echo "==> Copying database and search index (about 28 GB)"
RESTART=0
if [ "${KEEP_RUNNING:-0}" != "1" ] && docker ps --format '{{.Names}}' | grep -qx gamefaqs-server; then
  docker stop gamefaqs-server >/dev/null
  RESTART=1
fi
restart_server() { [ "$RESTART" = "1" ] && docker start gamefaqs-server >/dev/null && RESTART=0 || true; }
trap 'restart_server; docker rm -f "$STAGE_CTR" >/dev/null 2>&1 || true; docker volume rm "$STAGE_VOL" >/dev/null 2>&1 || true' EXIT
FILES="gamefaqs.db gamefaqs.db.ann gamefaqs.db.vec gamefaqs.db.vec.meta.json"
rm -f "$OUT/data.tar" "$OUT/data.tar.zst"
if command -v zstd >/dev/null; then
  # shellcheck disable=SC2086
  docker run --rm -v "$DATA_VOL":/d:ro alpine tar -C /d -cf - $FILES | zstd -T0 -3 -q -o "$OUT/data.tar.zst"
else
  # shellcheck disable=SC2086
  docker run --rm -v "$DATA_VOL":/d:ro alpine tar -C /d -cf - $FILES > "$OUT/data.tar"
fi
restart_server

echo "==> Saving container images"
docker tag "$SERVER_IMAGE" gamefaqs-server:packaged
docker pull -q "ollama/ollama:${OLLAMA_VERSION}" >/dev/null
docker pull -q alpine >/dev/null
docker save gamefaqs-server:packaged "$MCP_IMAGE" "ollama/ollama:${OLLAMA_VERSION}" alpine -o "$OUT/images.tar"

echo "==> Writing install files"
cp deploy/docker-compose.server.yml deploy/install.sh "$OUT/"
chmod +x "$OUT/install.sh"
cat > "$OUT/package.env" <<EOF
OLLAMA_VERSION=${OLLAMA_VERSION}
EMBEDDING_MODEL=${MODEL}
MODEL_DIGEST=${DIGEST}
PACKAGED_AT=$(date -u +%Y-%m-%dT%H:%M:%SZ)
SOURCE_COMMIT=$(git rev-parse --short HEAD 2>/dev/null || echo unknown)
EOF
( cd "$OUT" && sha256sum images.tar ollama-models.tar data.tar* docker-compose.server.yml package.env > SHA256SUMS )

echo
echo "Package ready: $OUT"
du -sh "$OUT"/* | sed 's/^/    /'
echo "Copy the directory to the target machine and run ./install.sh there."
