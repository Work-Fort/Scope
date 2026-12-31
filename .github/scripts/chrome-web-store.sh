#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# Uploads a zip to the Chrome Web Store (API v2) and, unless the mode is upload_only,
# submits it for review.
#
# Usage: chrome-web-store.sh <file.zip> <upload_only|staged|default>
# Needs ACCESS_TOKEN, CHROME_PUBLISHER_ID and CHROME_EXTENSION_ID.
set -euo pipefail

zip=$1 mode=$2
case $mode in
  upload_only) type= ;;
  staged) type=STAGED_PUBLISH ;;
  default) type=DEFAULT_PUBLISH ;;
  *) echo "::error::The mode is upload_only, staged or default, not '$mode'." >&2; exit 2 ;;
esac
[ -s "$zip" ] || { echo "::error::No $zip." >&2; exit 2; }

api=https://chromewebstore.googleapis.com
item=publishers/${CHROME_PUBLISHER_ID:?}/items/${CHROME_EXTENSION_ID:?}
answer=$(mktemp)
trap 'rm -f "${answer:?}"' EXIT

# call <what it does> <curl arguments>...: leaves the answer in $answer.
call() {
  local what=$1 status
  shift
  # The token comes on stdin, so that no list of processes shows it.
  status=$(curl -sS --max-time 300 -o "$answer" -w '%{http_code}' -H @- "$@" \
    <<< "Authorization: Bearer ${ACCESS_TOKEN:?}")
  if [ "$status" != 200 ]; then
    echo "::error::$what failed: HTTP $status" >&2
    cat "$answer" >&2
    exit 1
  fi
}

call "The upload" -X POST -H 'Content-Type: application/zip' -T "$zip" "$api/upload/v2/$item:upload"
state=$(jq -r '.uploadState // empty' "$answer")
for ((i = 0; i < ${POLLS:-30}; i++)); do
  [ "$state" = IN_PROGRESS ] || break
  sleep "${POLL_SECONDS:-10}"
  call "Asking for the state of the upload" "$api/v2/$item:fetchStatus"
  state=$(jq -r '.lastAsyncUploadState // empty' "$answer")
done
if [ "$state" != SUCCEEDED ]; then
  echo "::error::The upload did not succeed: ${state:-no state}" >&2
  cat "$answer" >&2
  exit 1
fi
echo "Uploaded $zip to $item."

if [ -z "$type" ]; then
  echo "Not submitted for review (upload_only): do that in the Chrome Web Store dashboard."
  exit 0
fi
call "Submitting for review" -X POST -H 'Content-Type: application/json' \
  --data "{\"publishType\":\"$type\"}" "$api/v2/$item:publish"
echo "Submitted for review with $type: $(jq -r '.state // "no state"' "$answer")"
jq -r '.warningInfo // empty | "::warning::The store warns: \(tojson)"' "$answer"
