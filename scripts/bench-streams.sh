#!/usr/bin/env bash
# Measures upload throughput for different numbers of parallel streams.
#
#   bash scripts/bench-streams.sh [size_in_MiB] [runs_per_setting]
#   bash scripts/bench-streams.sh 200 3
#
# Needs the Master and the storage nodes running.
#
# Every run uploads a FRESH random file. Uploading the same file twice would make the
# nodes skip the disk write (the chunk already exists), and the numbers would be fake.
# Time spent creating the random file is not counted.

SIZE_MIB=${1:-200}
RUNS=${2:-3}
STREAMS_LIST=${STREAMS_LIST:-"1 2 4 8"}

cd "$(dirname "$0")/.." || exit 1
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT

echo "file size: ${SIZE_MIB} MiB, runs per setting: ${RUNS}"
echo "(MiB/s of file data per run; take the MEDIAN of each row)"
echo
printf "%-8s | %s\n" "streams" "runs"
echo "---------+---------------------------"

for s in $STREAMS_LIST; do
  line=""
  for r in $(seq 1 "$RUNS"); do
    head -c $((SIZE_MIB * 1024 * 1024)) /dev/urandom > "$TMP/f.bin"
    mibps=$(node client/upload.mjs "$TMP/f.bin" --streams "$s" --json 2>/dev/null \
      | node -pe 'JSON.parse(require("fs").readFileSync(0,"utf8")).uploadMiBps' 2>/dev/null) \
      || mibps="FAIL"
    line="$line ${mibps:-FAIL}"
  done
  printf "%-8s | %s\n" "$s" "$line"
done