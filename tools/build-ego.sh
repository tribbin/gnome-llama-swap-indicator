#!/bin/sh
# Package source files for EGO. GNOME compiles the schema XML on install;
# manual directory copies still use the compiled file in extension/schemas/.
set -eu

root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
output_dir=${1:-"$root/dist"}
mkdir -p "$output_dir"
archive="$output_dir/llama-swap-indicator.zip"

# zip updates existing archives, so remove an earlier build before excluding
# the compiled schema. Otherwise it could survive as a stale archive member.
rm -f "$archive"
(cd "$root/extension" && zip -qr "$archive" . -x 'schemas/gschemas.compiled')

if unzip -Z1 "$archive" | grep -q '^schemas/gschemas.compiled$'; then
    echo "compiled schema unexpectedly included in $archive" >&2
    exit 1
fi
if ! unzip -Z1 "$archive" | grep -q '^schemas/org.gnome.shell.extensions.llama-swap-indicator.gschema.xml$'; then
    echo "schema XML missing from $archive" >&2
    exit 1
fi
echo "$archive"
