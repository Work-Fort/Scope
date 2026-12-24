#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# Re-run the jobs of a finished workflow run that never got a GitHub runner.
#
# When GitHub is short of hosted runners (mostly macOS arm64) it cancels a
# queued job after about 15 minutes. Such a job has no runner, no steps and a
# "was not acquired by Runner" annotation. Anything else that did not pass (a
# real failure, a job somebody cancelled) is left alone, together with the
# whole run: the API can only re-run all unsuccessful jobs at once.
#
# Environment: GH_TOKEN (actions: write, checks: read), REPO (owner/name),
# RUN_ID, MAX_ATTEMPTS (attempts per run, the first one included).
set -euo pipefail

: "${REPO:?}" "${RUN_ID:?}" "${MAX_ATTEMPTS:?}"

skip() {
  echo "Not re-running: $1"
  exit 0
}

run="$(gh api "repos/$REPO/actions/runs/$RUN_ID")"
attempt="$(jq -r .run_attempt <<<"$run")"
[ "$(jq -r .status <<<"$run")" = completed ] || skip "the run is in progress again"
[ "$attempt" -lt "$MAX_ATTEMPTS" ] || skip "attempt $attempt of $MAX_ATTEMPTS was the last one"

# A pull request that has a newer push doesn't need the old commit's result.
# Runs on master always go on: every release needs its macOS installers.
if [ "$(jq -r .event <<<"$run")" = pull_request ]; then
  workflow="$(jq -r .workflow_id <<<"$run")"
  newer="$(gh api -X GET "repos/$REPO/actions/workflows/$workflow/runs" \
    -f event=pull_request -f branch="$(jq -r .head_branch <<<"$run")" -F per_page=50 |
    jq --argjson run "$run" '[.workflow_runs[]
      | select(.head_repository.id == $run.head_repository.id and .run_number > $run.run_number)]
      | length')"
  [ "$newer" -eq 0 ] || skip "the pull request has a newer run"
fi

unsuccessful="$(gh api --paginate "repos/$REPO/actions/runs/$RUN_ID/attempts/$attempt/jobs?per_page=100" |
  jq -cs '[.[].jobs[] | select(.conclusion != "success" and .conclusion != "skipped" and .conclusion != "neutral")]')"
[ "$(jq length <<<"$unsuccessful")" -gt 0 ] || skip "no unsuccessful jobs"

other="$(jq -r '[.[]
  | select(.conclusion != "cancelled" or (.runner_name // "") != "" or (.steps // []) != [])
  | "\(.name) (\(.conclusion))"] | join(", ")' <<<"$unsuccessful")"
[ -z "$other" ] || skip "these jobs did not pass for another reason: $other"

# A queued job that somebody cancelled looks the same except for this.
for id in $(jq -r '.[].id' <<<"$unsuccessful"); do
  unassigned="$(gh api --paginate "repos/$REPO/check-runs/$id/annotations" |
    jq -s 'any(.[][]; (.message // "") | contains("was not acquired by Runner"))')"
  [ "$unassigned" = true ] || skip "job $id was cancelled for another reason"
done

names="$(jq -r 'map(.name) | join(", ")' <<<"$unsuccessful")"
gh api -X POST "repos/$REPO/actions/runs/$RUN_ID/rerun-failed-jobs" >/dev/null
echo "::notice::GitHub had no runner for: $names. Started attempt $((attempt + 1)) of $MAX_ATTEMPTS."
