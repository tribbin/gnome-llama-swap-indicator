#!/bin/sh
# Run every test harness with a hard timeout so a hung D-Bus call or
# subprocess cannot wedge the run. Exits nonzero if any harness fails or
# times out (timeout exits 124 on expiry).
set -u
cd "$(dirname "$0")/.."
# prefs-headless.mjs writes test/prefs-under-test.mjs and removes it on a
# clean exit; clean it up here too so a crashed run cannot leave it behind.
trap 'rm -f test/prefs-under-test.mjs' EXIT
status=0
for t in test/pollstate.mjs test/streamstate.mjs test/test.mjs test/prefs-headless.mjs; do
    echo "== $t =="
    if ! timeout 120 gjs -m "$t"; then
        status=1
    fi
done
exit "$status"
