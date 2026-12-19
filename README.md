# llama-swap indicator

A GNOME Shell panel indicator for [llama-swap](https://github.com/mostlygeek/llama-swap)
servers: one orb in the top panel per server.

![The panel orb and the menu of a busy server: the name and model row, the live status rows (one per parallel session), the sharing row, and unload](img/menu.png)

## Features

- One icon per server: down, idle, loading, ready, or busy.
- Live decode speed and prefill progress.
- One menu row per parallel session.
- Unload model and Open Web UI from the menu.
- Optional sharing control, driven by your own scripts.
- Any number of servers, each with its own API key if the server needs one.
- Settings stored in dconf, API keys in the system keyring.

<img src="img/states.svg" alt="The five panel icon states: down, idle, loading, ready, busy" width="440">

## Install

1. Copy the `extension/` directory to
   `~/.local/share/gnome-shell/extensions/llama-swap-indicator@tribbin.github.io`
   (the folder must be named exactly the uuid).
2. `gnome-extensions enable llama-swap-indicator@tribbin.github.io`
3. On Wayland, log out and back in.

Updating means re-copying and logging out again; the shell caches extension code.

## Configuration

Open Settings from the extension's row menu in the Extensions app. Each server
has a name, a URL, an API key, and optional sharing control scripts.

![The prefs dialog: the server list with one server, its row expanded](img/prefs.png)

The sharing scripts: an allow command and a block command flip sharing, and a
status command reports the state. The status output is searched for the whole
words `off`/`blocked` or `on`/`allowed` (case-insensitive); empty output falls
back to the exit code, 0 meaning on.

## Tests

`tools/run-tests.sh` runs all four gjs test harnesses (264 checks).

## License

GPL-2.0-or-later. Works on GNOME Shell 46-49.
