// One panel icon and menu per enabled server. Model status comes from the
// event stream; polls reconcile missed events and carry metrics, proxy, and
// errors. Every Soup message is built in js/route.js, which applies the
// trusted-route and certificate gates.
//
// Where things live: this file is the manager. js/ui/ builds the menu and
// its widgets. js/io/ holds everything that talks to the outside world:
// the streams, Secret Service keys (keyring.js), dconf settings
// (config.js) and the sharing commands the user configures (sharing.js
// runs them as user processes). js/state/ holds the pure logic, with no
// Shell imports, so the test harness can load it.

import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import { Extension, gettext as _ }
    from 'resource:///org/gnome/shell/extensions/extension.js';
import { readConfig, onChange, dispose as disposeConfig } from './js/io/config.js';
import { invalidate } from './js/io/keyring.js';
import { ServerIndicator, NAME } from './js/ui/serverindicator.js';
import { makeButton } from './js/ui/widgets.js';

export default class LlamaSwapIndicator extends Extension {
    enable() {
        // Drop all cached keys: the prefs dialog writes them from another
        // process, and disable/enable does not reset this cache.
        invalidate();
        this._indicators = [];
        this._configureButton = null;
        this._configureKey = null;
        this._handlers = [];
        this._rebuildId = 0;
        this._keyRefreshId = 0;
        // read once before subscribing so any lazy migration write does not
        // bounce back as a config change and trigger a redundant rebuild
        readConfig(this.path);
        // A structural edit (server list, poll interval, trusted hosts)
        // rebuilds the panel; a key-generation bump only drops the keyring
        // cache and re-polls (keys are not in dconf; see config.js
        // bumpKeyGeneration).
        this._unsubConfig = onChange(this.path, (cfg, key) => {
            if (key === 'key-generation')
                this._scheduleKeyRefresh();
            else
                this._scheduleRebuild();
        });
        this._rebuild();
    }

    disable() {
        if (this._unsubConfig) {
            this._unsubConfig();
            this._unsubConfig = null;
        }
        if (this._rebuildId) {
            GLib.source_remove(this._rebuildId);
            this._rebuildId = 0;
        }
        if (this._keyRefreshId) {
            GLib.source_remove(this._keyRefreshId);
            this._keyRefreshId = 0;
        }
        for (const ind of this._indicators)
            ind.destroy();
        this._indicators = [];
        this._destroyConfigureButton();
        this._clearPanel();
        // Release the module-level GSettings instance and keyring cache so
        // the next enable() starts clean.
        disposeConfig();
        invalidate();
    }

    // Debounce rebuilds so a burst of prefs writes (each field change rewrites
    // the whole servers list) collapses into one panel rebuild.
    _scheduleRebuild() {
        if (this._rebuildId)
            GLib.source_remove(this._rebuildId);
        this._rebuildId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 300, () => {
            this._rebuildId = 0;
            this._rebuild();
            return false;
        });
    }

    // An API key changed in the prefs process (the key-generation counter
    // moved). No rebuild needed: drop the keyring cache and re-poll each
    // server at once. Debounced like the rebuild.
    _scheduleKeyRefresh() {
        if (this._keyRefreshId)
            GLib.source_remove(this._keyRefreshId);
        this._keyRefreshId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 300, () => {
            this._keyRefreshId = 0;
            invalidate();
            for (const ind of this._indicators)
                ind.keyChanged();
            return false;
        });
    }

    _rebuild() {
        const cfg = readConfig(this.path);
        this.pollSeconds = cfg.pollSeconds || 5;
        // The trusted-host list is read fresh per rebuild; a trusted-hosts
        // change is structural and triggers one, so no gate decision
        // survives a config change. Both gates read this one list.
        this.trustedHosts = cfg.trustedHosts || [];

        for (const ind of this._indicators)
            ind.destroy();
        this._indicators = [];
        this._destroyConfigureButton();

        const enabled = cfg.servers.filter(s => s.enabled);
        if (enabled.length === 0) {
            this._buildConfigureButton();
        } else {
            enabled.forEach((entry, i) => {
                // One bad server must not take the rest of the panel down:
                // log and continue instead of aborting the loop.
                try {
                    const ind = new ServerIndicator(this, entry);
                    this._indicators.push(ind);
                    Main.panel.addToStatusArea(ind.statusKey, ind.button,
                        1 + i, 'right');
                    ind.start();
                } catch (e) {
                    logError(e, 'llama-swap-indicator: could not build the '
                        + `indicator for ${entry.id}`);
                }
            });
        }
    }

    _on(item, signal, cb) {
        this._handlers.push([item, item.connect(signal, cb)]);
    }

    // The fallback icon shown when no server is enabled: a way back into the
    // prefs from the panel so the tool always recovers itself.
    _buildConfigureButton() {
        const { button, icon } = makeButton('llama-swap');
        const file = GLib.build_filenamev([this.path, 'icons', 'llama-idle.svg']);
        icon.set_gicon(Gio.FileIcon.new(Gio.File.new_for_path(file)));

        const menu = button.menu;
        const addServer = new PopupMenu.PopupMenuItem(_('Add server\u2026'));
        this._on(addServer, 'activate', () => this.openPreferences());
        menu.addMenuItem(addServer);
        const settings = new PopupMenu.PopupMenuItem(_('Settings'));
        this._on(settings, 'activate', () => this.openPreferences());
        menu.addMenuItem(settings);

        this._configureKey = `${NAME}:configure`;
        Main.panel.addToStatusArea(this._configureKey, button, 1, 'right');
        this._configureButton = button;
    }

    // Disconnect the row handlers, then remove the button.
    _destroyConfigureButton() {
        for (const [item, id] of this._handlers)
            item.disconnect(id);
        this._handlers = [];
        if (this._configureButton) {
            const area = Main.panel.statusArea;
            if (this._configureKey && area &&
                    area[this._configureKey] === this._configureButton)
                delete area[this._configureKey];
            this._configureButton.destroy();
            this._configureButton = null;
            this._configureKey = null;
        }
    }

    // Remove any leftover panel entries under this extension's namespace.
    _clearPanel() {
        const area = Main.panel.statusArea;
        if (!area)
            return;
        for (const key of Object.keys(area)) {
            if (key === NAME || key.startsWith(NAME + ':')) {
                const actor = area[key];
                delete area[key];
                if (actor)
                    actor.destroy();
            }
        }
    }

    // Share start/stop are the user's own argv. communicate reaps the
    // child. The first argument is stdin, which these commands do not use.
    // Returns whether the process launched.
    spawn(cmd, args) {
        try {
            const proc = Gio.Subprocess.new([cmd].concat(args),
                Gio.SubprocessFlags.STDOUT_SILENCE |
                Gio.SubprocessFlags.STDERR_SILENCE);
            proc.communicate_utf8_async(null, null, () => {});
            return true;
        } catch (e) {
            logError(e, 'llama-swap-indicator spawn');
            return false;
        }
    }

    addTimeout(interval, cb) {
        return GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, interval, cb);
    }
}
