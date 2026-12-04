#!/usr/bin/env bash
# Runs every test suite and prints one line per suite.
# Exit code is 0 only if every suite passes.
#
#   bash scripts/test-all.sh
#
# None of these tests need PostgreSQL, Redis, or running servers.

cd "$(dirname "$0")/.." || exit 1

suites=(
  master/src/ring/test.js
  master/src/tickets/test.js
  master/src/placement.test.js
  master/src/quorum.test.js
  master/src/manifest.test.js
  master/src/heartbeat.test.js
  master/src/repair.test.js
  storage-node/src/replicate.test.js
  scripts/repair-integration-test.mjs
)

failed=0
total_passed=0

for suite in "${suites[@]}"; do
  output=$(node "$suite" 2>&1)
  code=$?
  summary=$(echo "$output" | grep -E '[0-9]+ passed, [0-9]+ failed' | tail -1 | sed 's/^ *//')
  passed=$(echo "$summary" | sed -E 's/^([0-9]+) passed.*/\1/')
  [[ "$passed" =~ ^[0-9]+$ ]] && total_passed=$((total_passed + passed))

  if [ "$code" -eq 0 ]; then
    printf "PASS  %-44s %s\n" "$suite" "$summary"
  else
    printf "FAIL  %-44s %s\n" "$suite" "${summary:-did not run (see below)}"
    echo "$output" | grep -E "FAIL|Error|Cannot find" | head -5 | sed 's/^/        /'
    failed=$((failed + 1))
  fi
done

echo
if [ "$failed" -eq 0 ]; then
  echo "All ${#suites[@]} suites passed ($total_passed tests)."
else
  echo "$failed of ${#suites[@]} suites failed."
  exit 1
fi