#!/bin/sh
# Keep the live dconf database, keyring files, D-Bus service and control
# socket out of the config/keyring test. The other harnesses need no service.
set -eu
cd "$(dirname "$0")/.."

tmp_parent=${TMPDIR:-/tmp}
if [ -d /tmp/opencode ]; then
    tmp_parent=/tmp/opencode
fi
test_root=$(mktemp -d "$tmp_parent/llama-swap-backend.XXXXXX")
trap 'rm -rf "$test_root"' EXIT
mkdir -p "$test_root/home" "$test_root/config" "$test_root/data" "$test_root/runtime"
chmod 700 "$test_root/runtime"

(
    export HOME="$test_root/home"
    export XDG_CONFIG_HOME="$test_root/config"
    export XDG_DATA_HOME="$test_root/data"
    export XDG_RUNTIME_DIR="$test_root/runtime"
    # Avoid starting GVfs on the private bus and leaving a runtime mount.
    export GIO_USE_VFS=local
    unset GNOME_KEYRING_CONTROL GNOME_KEYRING_PID SSH_AUTH_SOCK

    dbus-run-session -- sh -c '
        set -eu
        has_service() {
            [ "$(gdbus call --session --dest org.freedesktop.DBus \
                --object-path /org/freedesktop/DBus \
                --method org.freedesktop.DBus.NameHasOwner \
                org.freedesktop.secrets)" = "(true,)" ]
        }
        if has_service; then
            echo "Secret Service already present on test bus" >&2
            exit 1
        fi

        printf "\n" | gnome-keyring-daemon --foreground --unlock \
            --components=secrets --control-directory="$XDG_RUNTIME_DIR/keyring" \
            > "$HOME/keyring.log" 2>&1 &
        daemon=$!
        trap '\''kill "$daemon" 2>/dev/null || :; wait "$daemon" 2>/dev/null || :'\'' EXIT

        i=0
        while ! has_service && [ "$i" -lt 50 ]; do
            sleep 0.1
            i=$((i + 1))
        done
        if ! has_service; then
            echo "Isolated Secret Service did not start" >&2
            cat "$HOME/keyring.log" >&2
            exit 1
        fi
        timeout 120 gjs -m test/test.mjs
    '
)
