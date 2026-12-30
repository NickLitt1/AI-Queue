#!/usr/bin/env bash
# When the transcript artifact can't be uploaded (the owner's Actions storage is full, say): keep this
# run's files on the runner instead.
#
#   keep-transcript.sh            copy $AIQ_OUT_DIR to <cache>/kept/<run id>-<attempt>
#   keep-transcript.sh prune      delete kept runs older than AIQ_KEEP_DAYS (default 30)
#
# <cache> is AIQ_CACHE_DIR (default ~/.cache/ai-queue). The text files are already redacted. work.bundle
# is raw git data: it is in $AIQ_OUT_DIR only when scan-commits.mjs found no secret shape in it (else
# keep-unpushed.sh put it in this folder itself). Only the runner's user can read the folder.
set -uo pipefail
KEEP="${AIQ_CACHE_DIR:-$HOME/.cache/ai-queue}/kept"

if [[ "${1:-}" == prune ]]; then
  days="${AIQ_KEEP_DAYS:-30}"; [[ "$days" =~ ^[0-9]+$ ]] || days=30
  [[ -d "$KEEP" ]] || exit 0
  # Only folders this script names.
  find "$KEEP" -mindepth 1 -maxdepth 1 -type d -regex '.*/[0-9]+-[0-9]+' -mtime +"$days" -exec rm -rf -- {} +
  exit 0
fi

: "${AIQ_OUT_DIR:?AIQ_OUT_DIR is required}" "${GITHUB_RUN_ID:?}"
dest="$KEEP/$GITHUB_RUN_ID-${GITHUB_RUN_ATTEMPT:-1}"
umask 077
mkdir -p "$dest" || exit 1
found=0
for f in transcript.jsonl result.json stderr.log prompt.md unpushed.txt work.bundle; do
  [[ -f "$AIQ_OUT_DIR/$f" ]] || continue
  cp -- "$AIQ_OUT_DIR/$f" "$dest/$f" || exit 1
  found=1
done
[[ $found == 1 ]] || { rmdir "$dest" 2>/dev/null; echo "keep-transcript: nothing to keep"; exit 0; }
[[ ! -f "$dest/transcript.jsonl" ]] || gzip -f "$dest/transcript.jsonl"
echo "::warning title=Transcript kept on the runner::The artifact upload failed. The files are on ${RUNNER_NAME:-this runner} in $dest"
# shellcheck disable=SC2016  # the backticks are literal Markdown
[[ -z "${GITHUB_STEP_SUMMARY:-}" ]] \
  || printf '\nThe transcript upload failed. The files are on runner `%s`, in `%s`.\n' "${RUNNER_NAME:-?}" "$dest" >> "$GITHUB_STEP_SUMMARY"
