# llama-swap indicator

A GNOME Shell panel indicator for [llama-swap](https://github.com/mostlygeek/llama-swap)
servers: one orb in the top panel per server.

<img src="img/screenshot-wide.png" alt="The settings dialog with one server, its row closed, and the panel orb with its dropdown open">

## Features

- One icon per server: down, idle, loading, ready, busy, or blocked.
- Tells you when a route is unencrypted or the certificate is not trusted.
- Any number of servers.
- Live decode speed and prefill progress.
- Display parallel sessions per server.
- Unload model and Open Web UI from the menu.
- Optional sharing control, driven by your own scripts.
- Settings stored in dconf, API keys in your keyring.

<img src="img/states.svg" alt="The six panel icon states: down, idle, loading, ready, busy, blocked" width="100%">

## Install

Download the latest release ZIP and install it:

    wget https://github.com/tribbin/gnome-llama-swap-indicator/releases/latest/download/llama-swap-indicator.zip
    gnome-extensions install --force llama-swap-indicator.zip

Log out and back in so GNOME Shell picks up the extension, then enable it:

    gnome-extensions enable llama-swap-indicator@tribbin.github.io

The same steps upgrade to a newer release.

## llama-swap setup

To enable model metrics, add `--metrics` to the llama.cpp model's `cmd` in the
llama-swap YAML.

## Configuration

<img src="img/prefs.png" alt="The prefs dialog: the server list with one server, its row expanded, showing the sharing commands">

The sharing integration is optional and runs your own scripts
to cover your needs.

Allow and block commands run to completion: the extension never
kills them and ignores their exit codes. Every click runs the command
again, so keep scripts idempotent.

| Command | Expected return |
| --- | --- |
| allow | *nothing; its output is ignored* |
| block | *nothing; its output is ignored* |
| status | `on`/`allowed` or `off`/`blocked` as whole words, case-insensitive.<br>The exit code can be used instead of the output: 0 means on. |

## License

GPL-2.0-or-later. Works on GNOME Shell 46-51.
