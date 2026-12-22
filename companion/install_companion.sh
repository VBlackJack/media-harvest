#!/usr/bin/env bash
# Copyright 2026 Julien Bombled
#
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#     http://www.apache.org/licenses/LICENSE-2.0
#
# Unless required by applicable law or agreed to in writing, software
# distributed under the License is distributed on an "AS IS" BASIS,
# WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
# See the License for the specific language governing permissions and
# limitations under the License.

set -euo pipefail

EXTENSION_ID="${1:-}"
HOST_NAME="com.mediaharvest.companion"

# Usage: bash ./companion/install_companion.sh [<32-char-extension-id>]
# Without an id only the Firefox host manifest is installed; with an id the
# Chromium manifests (Chrome, Chromium, Edge) are installed as well.
if [[ -n "${EXTENSION_ID}" && ! "${EXTENSION_ID}" =~ ^[a-p]{32}$ ]]; then
  echo "Usage: bash ./companion/install_companion.sh [<32-char-extension-id>]" >&2
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
HOST_SCRIPT="${SCRIPT_DIR}/media_harvest_host.py"

if [[ ! -f "${HOST_SCRIPT}" ]]; then
  echo "Missing companion script: ${HOST_SCRIPT}" >&2
  exit 1
fi

chmod +x "${HOST_SCRIPT}"

FIREFOX_EXTENSION_ID="media-harvest@julienbombled.dev"
TARGET_DIRS=()
FIREFOX_DIRS=()
if [[ "$(uname -s)" == "Darwin" ]]; then
  TARGET_DIRS+=(
    "${HOME}/Library/Application Support/Google/Chrome/NativeMessagingHosts"
    "${HOME}/Library/Application Support/Chromium/NativeMessagingHosts"
    "${HOME}/Library/Application Support/Microsoft Edge/NativeMessagingHosts"
  )
  FIREFOX_DIRS+=(
    "${HOME}/Library/Application Support/Mozilla/NativeMessagingHosts"
  )
else
  TARGET_DIRS+=(
    "${HOME}/.config/google-chrome/NativeMessagingHosts"
    "${HOME}/.config/chromium/NativeMessagingHosts"
    "${HOME}/.config/microsoft-edge/NativeMessagingHosts"
  )
  FIREFOX_DIRS+=(
    "${HOME}/.mozilla/native-messaging-hosts"
  )
fi

if command -v python3 >/dev/null 2>&1; then
  MANIFEST_CONTENT=""
  if [[ -n "${EXTENSION_ID}" ]]; then
    MANIFEST_CONTENT="$(python3 -c 'import json, sys; print(json.dumps({
    "name": sys.argv[1],
    "description": "Media Harvest Native Messaging companion for yt-dlp and ffmpeg",
    "path": sys.argv[2],
    "type": "stdio",
    "allowed_origins": [f"chrome-extension://{sys.argv[3]}/"]
  }, indent=2))' "${HOST_NAME}" "${HOST_SCRIPT}" "${EXTENSION_ID}")"
  fi
  FIREFOX_MANIFEST_CONTENT="$(python3 -c 'import json, sys; print(json.dumps({
    "name": sys.argv[1],
    "description": "Media Harvest Native Messaging companion for yt-dlp and ffmpeg",
    "path": sys.argv[2],
    "type": "stdio",
    "allowed_extensions": [sys.argv[3]]
  }, indent=2))' "${HOST_NAME}" "${HOST_SCRIPT}" "${FIREFOX_EXTENSION_ID}")"
else
  ESCAPED_HOST_SCRIPT="${HOST_SCRIPT//\\/\\\\}"
  ESCAPED_HOST_SCRIPT="${ESCAPED_HOST_SCRIPT//\"/\\\"}"
  MANIFEST_CONTENT=""
  if [[ -n "${EXTENSION_ID}" ]]; then
    MANIFEST_CONTENT=$(cat <<EOF
{
  "name": "${HOST_NAME}",
  "description": "Media Harvest Native Messaging companion for yt-dlp and ffmpeg",
  "path": "${ESCAPED_HOST_SCRIPT}",
  "type": "stdio",
  "allowed_origins": [
    "chrome-extension://${EXTENSION_ID}/"
  ]
}
EOF
)
  fi
  FIREFOX_MANIFEST_CONTENT=$(cat <<EOF
{
  "name": "${HOST_NAME}",
  "description": "Media Harvest Native Messaging companion for yt-dlp and ffmpeg",
  "path": "${ESCAPED_HOST_SCRIPT}",
  "type": "stdio",
  "allowed_extensions": [
    "${FIREFOX_EXTENSION_ID}"
  ]
}
EOF
)
fi

if [[ -n "${EXTENSION_ID}" ]]; then
  for target_dir in "${TARGET_DIRS[@]}"; do
    mkdir -p "${target_dir}"
    manifest_path="${target_dir}/${HOST_NAME}.json"
    printf '%s\n' "${MANIFEST_CONTENT}" > "${manifest_path}"
    echo "Registered host manifest at: ${manifest_path}"
  done
else
  echo "Chromium registration skipped: pass the 32-char extension id as the first argument to register Chrome, Chromium and Edge."
fi

for target_dir in "${FIREFOX_DIRS[@]}"; do
  mkdir -p "${target_dir}"
  manifest_path="${target_dir}/${HOST_NAME}.json"
  printf '%s\n' "${FIREFOX_MANIFEST_CONTENT}" > "${manifest_path}"
  echo "Registered Firefox host manifest at: ${manifest_path}"
done

HAS_PYTHON=$(command -v python3 >/dev/null 2>&1 && echo "yes" || echo "no")
HAS_YTDLP=$(command -v yt-dlp >/dev/null 2>&1 && echo "yes" || echo "no")
HAS_FFMPEG=$(command -v ffmpeg >/dev/null 2>&1 && echo "yes" || echo "no")

echo "Checks -> Python: ${HAS_PYTHON} | yt-dlp: ${HAS_YTDLP} | ffmpeg: ${HAS_FFMPEG}"
