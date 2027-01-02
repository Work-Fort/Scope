#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# Uploads a zip to the Chrome Web Store (API v2) and, unless the mode is upload_only,
# submits it for review. Takes an older version that is still in review out of it first.
#
# Usage: chrome-web-store.sh <file.zip> <upload_only|staged|default>
# Needs ACCESS_TOKEN, CHROME_PUBLISHER_ID and CHROME_EXTENSION_ID.
# ONLY_IF_CHANGED=true: does nothing unless the extension changed between the release that
# the store has and HEAD. Needs the repository's history and tags.
set -euo pipefail

zip=$1 mode=$2
case $mode in
  upload_only) type= ;;
  staged) type=STAGED_PUBLISH ;;
  default) type=DEFAULT_PUBLISH ;;
  *) echo "::error::The mode is upload_only, staged or default, not '$mode'." >&2; exit 2 ;;
esac
[ -s "$zip" ] || { echo "::error::No $zip." >&2; exit 2; }
version=$(unzip -p "$zip" manifest.json | jq -er .version) ||
  { echo "::error::$zip has no manifest.json with a version." >&2; exit 2; }

# What ends up in the zip, without the tests and the docs.
inputs=(extensions/chrome LICENSE.md .mise/tasks/extension/build .mise/tasks/extension/zip
  ':!extensions/chrome/test' ':!extensions/chrome/vitest.config.ts' ':!extensions/chrome/*.md')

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

# say <line>: to the log and the run's summary.
say() { echo "$1" | tee -a "${GITHUB_STEP_SUMMARY:-/dev/null}"; }
# revision <field>: "<state> <version>" from a fetchStatus answer; "none -" without one.
revision() {
  jq -r --arg field "$1" '.[$field] // {} | "\(.state // "none") \(
    [.distributionChannels[]?.crxVersion // empty] | max_by(split(".") | map(tonumber)) // "-")"' "$answer"
}
# newer <a> <b>: whether version a is newer than version b.
newer() { [ "$1" != "$2" ] && [ "$(printf '%s\n' "$1" "$2" | sort -V | tail -n1)" = "$1" ]; }

call "Asking for the status" "$api/v2/$item:fetchStatus"
read -r live_state live <<< "$(revision publishedItemRevisionStatus)"
read -r sent_state sent <<< "$(revision submittedItemRevisionStatus)"
say "- Chrome Web Store, published: $live ($live_state)"
say "- Chrome Web Store, submitted: $sent ($sent_state)"
say "- This build: $version ($mode)"

if [ "${ONLY_IF_CHANGED:-false}" = true ]; then
  # A rejected version counts: sending the same code again wouldn't help. A cancelled one
  # doesn't, so that a run that failed after cancelling is made up for by the next.
  case $sent_state in
    PENDING_REVIEW | STAGED | REJECTED) last=$sent ;;
    *) last=$live ;;
  esac
  if [ "$sent_state" = REJECTED ]; then
    say "- The store rejected $sent: see the Chrome Web Store dashboard."
    echo "::warning::The Chrome Web Store rejected $sent."
  fi
  if [ "$last" != - ] && ! newer "$version" "$last"; then
    say "- Skipped: the store already has $last."
    exit 0
  fi
  if ! git rev-parse -q --verify "refs/tags/v$last^{commit}" > /dev/null; then
    say "- No release tag for the store's version ($last) to compare with, so this build counts as changed."
  else
    changed=$(git diff --name-only "refs/tags/v$last" HEAD -- "${inputs[@]}")
    if [ -z "$changed" ]; then
      say "- Skipped: the extension hasn't changed since v$last."
      exit 0
    fi
    say "- The extension changed since v$last."
    echo "$changed"
  fi
fi

if [ "$sent_state" = PENDING_REVIEW ]; then
  if [ -z "$type" ]; then
    echo "::warning::$sent is still in review, and upload_only doesn't cancel that; the store may refuse the upload."
  elif ! newer "$version" "$sent"; then
    echo "::error::$sent is in review, and $version isn't newer." >&2
    exit 1
  else
    call "Cancelling the review of $sent" -X POST -H 'Content-Type: application/json' --data '' \
      "$api/v2/$item:cancelSubmission"
    say "- Cancelled the review of $sent, which $version replaces."
  fi
fi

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
say "- Uploaded $version."

if [ -z "$type" ]; then
  say "- Not submitted for review (upload_only): do that in the Chrome Web Store dashboard."
  exit 0
fi
call "Submitting for review" -X POST -H 'Content-Type: application/json' \
  --data "{\"publishType\":\"$type\"}" "$api/v2/$item:publish"
say "- Submitted for review with $type: $(jq -r '.state // "no state"' "$answer")"
jq -r '.warningInfo // empty | "::warning::The store warns: \(tojson)"' "$answer"
