#!/bin/sh
# Package source files for EGO. GNOME compiles the schema XML on install;
# manual directory copies still use the compiled file in extension/schemas/.
set -eu

root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
output_dir=${1:-"$root/dist"}
version=${2:-}
if [ -n "$version" ]; then
    case "$version" in
        v[0-9]*) ;;
        *) echo "invalid release tag: $version" >&2; exit 1 ;;
    esac
    case "$version" in
        *[!A-Za-z0-9._-]*|*..*) echo "invalid release tag: $version" >&2; exit 1 ;;
    esac
fi
mkdir -p "$output_dir"
archive="$output_dir/llama-swap-indicator${version:+-$version}.zip"

# zip updates existing archives, so remove an earlier build before excluding
# the compiled schema. Otherwise it could survive as a stale archive member.
rm -f "$archive"
# The license lives at the repository root, not in extension/. The package
# copy excludes any LICENSE there, and the one root-level archive entry is
# added from the root file, so no second canonical copy can ship or drift.
(cd "$root/extension" && zip -qr "$archive" . -x 'schemas/gschemas.compiled' -x LICENSE)
(cd "$root" && zip -q "$archive" LICENSE)

if unzip -Z1 "$archive" | grep -q '^schemas/gschemas.compiled$'; then
    echo "compiled schema unexpectedly included in $archive" >&2
    exit 1
fi
if ! unzip -Z1 "$archive" | grep -q '^schemas/org.gnome.shell.extensions.llama-swap-indicator.gschema.xml$'; then
    echo "schema XML missing from $archive" >&2
    exit 1
fi
license_count=$(unzip -Z1 "$archive" | grep -cx '^LICENSE$' || true)
if [ "$license_count" != 1 ]; then
    echo "LICENSE missing or duplicated in $archive" >&2
    exit 1
fi
if ! unzip -p "$archive" LICENSE | cmp -s - "$root/LICENSE"; then
    echo "LICENSE in $archive differs from the repository root" >&2
    exit 1
fi
echo "$archive"
