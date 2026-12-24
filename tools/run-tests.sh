#!/bin/sh
# Run every test harness with a hard timeout so a hung D-Bus call or
# subprocess cannot wedge the run. Exits nonzero if any harness fails or
# times out (timeout exits 124 on expiry).
set -u
cd "$(dirname "$0")/.."
# prefs-headless.mjs writes test/prefs-under-test.mjs and removes it on a
# clean exit; clean it up here too so a crashed run cannot leave it behind.
tmp_parent=${TMPDIR:-/tmp}
if [ -d /tmp/opencode ]; then
    tmp_parent=/tmp/opencode
fi
test_home=$(mktemp -d "$tmp_parent/llama-swap-config.XXXXXX")
trap 'rm -f test/prefs-under-test.mjs; rm -rf "$test_home"' EXIT
status=0
for t in test/trust.mjs test/fmt.mjs test/route.mjs test/pollstate.mjs test/streamstate.mjs test/unloadstate.mjs test/liveslots.mjs test/observations.mjs test/metrics.mjs test/stream.mjs test/prefs-headless.mjs; do
    echo "== $t =="
    if ! timeout 120 gjs -m "$t"; then
        status=1
    fi
done
echo '== check-imports =='
if ! timeout 60 python3 tools/check-imports.py; then
    status=1
fi
echo '== test/test.mjs (isolated backends) =='
if ! timeout 135 tools/run-backend-test.sh; then
    status=1
fi
echo '== test/config-fallback.mjs =='
if ! LLAMA_SWAP_TEST_HOME="$test_home" HOME="$test_home" \
        timeout 120 gjs -m test/config-fallback.mjs; then
    status=1
fi
exit "$status"
