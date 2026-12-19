#!/usr/bin/env bash
# Compile the GSettings schema bundled with the extension.
#
# The extension loads its schema at runtime from extension/schemas/ via
# Gio.SettingsSchemaSource.new_from_directory + Gio.Settings.new_full, so the
# compiled gschemas.compiled must sit next to the .gschema.xml. Run this after
# editing the schema, and before building the ego zip.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
root="$(dirname "$here")"
schemas="$root/extension/schemas"

if ! command -v glib-compile-schemas >/dev/null 2>&1; then
    echo "glib-compile-schemas not found; install libglib2.0-bin (or glib2.0-devel)" >&2
    exit 1
fi

echo "compiling schemas in $schemas"
glib-compile-schemas "$schemas"
echo "ok: $schemas/gschemas.compiled"