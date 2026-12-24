#!/bin/sh
# Regenerate the translation template after UI strings change.
#
# xgettext comes from the gettext tools package: a build-machine need, never
# a user or extension need. The template is a committed artifact; the build
# and every installed copy run without any of these tools.
set -eu
root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
cd "$root"
mkdir -p po
version=$(git describe --tags --always 2>/dev/null || echo unknown)
find extension -name '*.js' -print0 | sort -z | xargs -0 xgettext \
    --from-code=UTF-8 --language=JavaScript \
    --keyword=_ --keyword=ngettext:1,2 \
    --package-name='llama-swap indicator' \
    --package-version="$version" \
    --msgid-bugs-address='https://github.com/tribbin/gnome-llama-swap-indicator/issues' \
    --output='po/llama-swap-indicator@tribbin.github.io.pot'
echo 'po/llama-swap-indicator@tribbin.github.io.pot'