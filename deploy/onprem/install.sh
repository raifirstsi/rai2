#!/usr/bin/env bash
set -euo pipefail

PORT=4190
DATA_DIR="/var/lib/rai2"
WITH_OLLAMA=0
LICENSE_KEY=""
NO_OPEN=0

while [ "$#" -gt 0 ]; do
  case "$1" in
    --port) PORT="${2:-4190}"; shift 2 ;;
    --data-dir) DATA_DIR="${2:-/var/lib/rai2}"; shift 2 ;;
    --with-ollama) WITH_OLLAMA=1; shift ;;
    --license-key) LICENSE_KEY="${2:-}"; shift 2 ;;
    --no-open) NO_OPEN=1; shift ;;
    *) echo "Unknown flag: $1" >&2; exit 1 ;;
  esac
done

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ENV_FILE="${SCRIPT_DIR}/.env"

if [ ! -f "$ENV_FILE" ]; then
  gen_secret() {
    if command -v openssl >/dev/null 2>&1; then
      openssl rand -hex 32
    else
      head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n'
    fi
  }
  umask 077
  cat > "$ENV_FILE" <<ENVEOF
RAI2_PORT=${PORT}
OPENMAUSBOT_DATA_DIR=${DATA_DIR}
RAI2_CUSTOM_ONPREM=1
RAI2_LICENSE_TOKEN=${LICENSE_KEY}
RAI2_MASTER_KEK=$(gen_secret)
OMB_SESSION_SECRET=$(gen_secret)
RAI2_WEBHOOK_SECRET=$(gen_secret)
ENVEOF
  chmod 0600 "$ENV_FILE"
  echo "Generated $ENV_FILE with 0600 permissions."
fi

mkdir -p "$DATA_DIR"
PROFILE_ARGS=""
if [ "$WITH_OLLAMA" -eq 1 ]; then
  PROFILE_ARGS="--profile ollama"
fi

if [ "${RAI2_INSTALL_DRY_RUN:-0}" = "1" ]; then
  echo "Dry-run complete: env=$ENV_FILE data_dir=$DATA_DIR port=$PORT ollama=$WITH_OLLAMA no_open=$NO_OPEN"
  exit 0
fi

docker compose -f "${SCRIPT_DIR}/docker-compose.yml" ${PROFILE_ARGS} up -d --build
echo "RAI2 Enterprise On-Premise started on port ${PORT}!"
