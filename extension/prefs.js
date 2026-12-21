// Prefs dialog for the llama-swap indicator. Runs in a separate process from
// the shell (the Extensions app hosts it via the ExtensionPreferences API).
// Non-secret settings go through config.js (GSettings/dconf); per-server API
// keys through keyring.js (Secret Service).
//
// The Servers group is a list editor: one expander row per server (name, URL
// with inline validation and a plaintext-HTTP warning badge, API key,
// optional sharing commands, enabled switch, drag handle, delete button),
// with "Add server" as the last item. Structural changes write the whole
// list to the `servers` dconf key immediately; field edits are debounced
// (400 ms) with a flush on window close, so typing does not rebuild the
// panel on every keystroke. The shell picks the writes up through its
// config onChange hook.
import Adw from 'gi://Adw';
import Gtk from 'gi://Gtk';
import Gdk from 'gi://Gdk';
import GObject from 'gi://GObject';
import GLib from 'gi://GLib';
import { ExtensionPreferences } from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';
import { readConfig, writeConfig, normalizeEntry, displayName, urlParses,
         isPlaintextRemote, bumpKeyGeneration } from './js/config.js';
import { getKey, setKey, clearKey } from './js/keyring.js';

// Pure reorder: the new list after moving the item at fromIndex to sit
// immediately before (insertBefore true) or after toIndex. Exported so the
// headless prefs test can exercise it (a real drag cannot be simulated
// headlessly). Kept free of config and widget calls on purpose.
export function computeReorder(list, fromIndex, toIndex, insertBefore) {
    const out = list.slice();
    const item = out.splice(fromIndex, 1)[0];
    // After removing the dragged item, the target's index shifts down by one if
    // it sat after the dragged one.
    const toAdj = (fromIndex < toIndex) ? toIndex - 1 : toIndex;
    const insertIdx = insertBefore ? toAdj : toAdj + 1;
    out.splice(insertIdx, 0, item);
    return out;
}

// The drop-hint CSS is display-global, so register it only once even if the
// dialog is filled more than once in the same process.
let dropHintCssAdded = false;
// Same for the plaintext-warning tint.
let warnTintCssAdded = false;

export default class LlamaSwapIndicatorPrefs extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const extPath = this.path;
        const cfg = readConfig(extPath);
        // local working copy; the rows mutate these entries and the whole list
        // is written back on every change
        const servers = cfg.servers.map(normalizeEntry);

        const page = new Adw.PreferencesPage();

        // ---- Servers ------------------------------------------------------
        // "Add server" is the last item of the list, not a header button: it
        // reads as the row that turns into a new server. Re-appended after
        // the rows on every render so it stays at the bottom.
        const addBtn = new Gtk.Button({
            icon_name: 'list-add-symbolic',
            label: 'Add server',
        });
        addBtn.add_css_class('flat');
        addBtn.set_margin_top(6);
        addBtn.halign = Gtk.Align.FILL;

        const serverGroup = new Adw.PreferencesGroup({
            title: 'Servers',
            description: 'One panel icon per enabled server, in this order. '
                       + 'Drag the handle on the left to reorder.',
        });
        page.add(serverGroup);

        // All rows currently in serverGroup. Structural changes rebuild them;
        // field edits mutate the entries in place so focus is not lost.
        let serverRows = [];
        // The entry to expand after the next render, set by addServer so a
        // new server opens ready to fill in.
        let expandId = null;

        // Config writes: field edits are debounced so a burst of typing
        // collapses into one dconf write, hence one panel rebuild in the
        // shell. Structural changes write immediately. Any pending debounced
        // write is flushed on window close so the last edit is not lost.
        let persistId = 0;
        // The API key rows debounce their keyring writes the same way, but
        // each holds its pending write in its own closure, so each registers
        // a flush here and the close flush drains the list; otherwise a key
        // typed just before closing would be silently lost.
        const keyFlushes = [];
        const flushPersist = () => {
            if (persistId) {
                GLib.source_remove(persistId);
                persistId = 0;
            }
            writeConfig(extPath, { servers });
            for (const flush of keyFlushes)
                flush();
        };
        const persist = () => {
            if (persistId)
                GLib.source_remove(persistId);
            persistId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 400, () => {
                persistId = 0;
                writeConfig(extPath, { servers });
                return false;
            });
        };
        // Flush on close, however it happens: close-request covers the
        // window manager's close button, destroy and hide cover the
        // programmatic paths. An early flush is harmless.
        window.connect('close-request', flushPersist);
        window.connect('destroy', flushPersist);
        window.connect('hide', flushPersist);

        // Drag-reorder state: the id of the entry being dragged, set by the
        // handle's DragSource prepare and read by the row's DropTarget drop.
        // It doubles as the guard against unrelated drags (foreign drags never
        // run prepare, so this stays null and drop returns false).
        let draggingId = null;

        // Drop handler for one row: move the dragged entry to before (pointer in
        // the top half) or after (bottom half) this row. Returns whether the
        // drop was consumed.
        const handleDrop = (toIndex, row, y) => {
            const fromIndex = servers.findIndex(s => s.id === draggingId);
            draggingId = null;
            if (fromIndex < 0 || fromIndex === toIndex)
                return false;
            const h = row.get_height() || 1;
            const insertBefore = y < h / 2;
            const next = computeReorder(servers, fromIndex, toIndex,
                insertBefore);
            servers.length = 0;
            servers.push(...next);
            flushPersist();
            renderServers();
            return true;
        };

        // Drop-position feedback: while a drag hovers a row, mark the edge
        // the row would be inserted at (top = before, bottom = after), the
        // same y < h/2 decision handleDrop makes. The CSS is registered once;
        // each row's DropTarget toggles the classes.
        if (!dropHintCssAdded) {
            const dropHintCss = new Gtk.CssProvider();
            dropHintCss.load_from_string(
                '.drop-before { box-shadow: inset 0 3px 0 0 #3584e4; }'
                + '.drop-after { box-shadow: inset 0 -3px 0 0 #3584e4; }');
            Gtk.StyleContext.add_provider_for_display(
                Gdk.Display.get_default(), dropHintCss,
                Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION);
            dropHintCssAdded = true;
        }
        if (!warnTintCssAdded) {
            const warnTintCss = new Gtk.CssProvider();
            warnTintCss.load_from_string(
                '.plaintext-warning { color: #cd9309; }');
            Gtk.StyleContext.add_provider_for_display(
                Gdk.Display.get_default(), warnTintCss,
                Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION);
            warnTintCssAdded = true;
        }

        const setDropHint = (row, y) => {
            const h = row.get_height() || 1;
            row.remove_css_class('drop-before');
            row.remove_css_class('drop-after');
            row.add_css_class(y < h / 2 ? 'drop-before' : 'drop-after');
        };
        const clearDropHint = (row) => {
            row.remove_css_class('drop-before');
            row.remove_css_class('drop-after');
        };

        const remove = (index) => {
            const [gone] = servers.splice(index, 1);
            flushPersist();
            renderServers();
            // Drop the deleted server's keyring entry: nothing else removes
            // one, and a re-added server gets a fresh id and slot, so the
            // key would otherwise stay stored forever. No key-generation
            // bump: the shell rebuilds on the config change and the slot's
            // cache entry expires on its own.
            if (gone)
                clearKey(gone.keySlot);
        };

        const addServer = () => {
            const entry = normalizeEntry({});
            servers.push(entry);
            flushPersist();
            expandId = entry.id;
            renderServers();
        };
        addBtn.connect('clicked', addServer);

        const buildServerRow = (entry, index) => {
            const isNew = !entry.name && !entry.url;
            const row = new Adw.ExpanderRow({
                title: isNew ? 'New server' : displayName(entry),
                subtitle: entry.url,
            });

            // Drag handle on the left: grab it to reorder this server. The
            // id (not the index) survives a mid-drag rebuild.
            const handle = new Gtk.Button({
                icon_name: 'list-drag-handle-symbolic',
                tooltip_text: 'Drag to reorder',
            });
            handle.add_css_class('flat');
            const drag = new Gtk.DragSource({ actions: Gdk.DragAction.MOVE });
            drag.connect('prepare', () => {
                draggingId = entry.id;
                // The drag payload must NOT be plain text: the row's
                // Gtk.Entries are text drop targets, so a text payload gets
                // pasted into whichever entry is under the pointer. A
                // G_TYPE_INT marker satisfies prepare's content contract and
                // is rejected by the string-only entries, so the drop falls
                // through to the row DropTarget below.
                const value = new GObject.Value();
                value.init(GObject.TYPE_INT);
                value.set_int(0);
                return Gdk.ContentProvider.new_for_value(value);
            });
            handle.add_controller(drag);
            row.add_prefix(handle);

            // Adw places the last suffix closest to the title. Keep this
            // after the switch and trash so neither control is displaced.
            const warnBadge = new Gtk.Box({
                spacing: 4,
                valign: Gtk.Align.CENTER,
                tooltip_text: 'Plain HTTP sends the API key and prompts '
                    + 'unencrypted.',
            });
            warnBadge.append(new Gtk.Image({
                icon_name: 'dialog-warning-symbolic',
            }));
            warnBadge.append(new Gtk.Label({ label: 'Unencrypted' }));
            warnBadge.add_css_class('plaintext-warning');
            warnBadge.set_visible(isPlaintextRemote(entry.url));

            // Drop target for reordering: dropping onto this row moves the
            // dragged server to before (top half) or after (bottom half) it.
            // set_gtypes is load-bearing, not cosmetic: with no formats set
            // the format intersection at drop time is empty, the value load
            // fails, and the drop signal is never emitted (and the accept
            // step hides this until drop time). The type must match the
            // G_TYPE_INT payload from prepare above.
            const drop = new Gtk.DropTarget({ actions: Gdk.DragAction.MOVE });
            drop.set_gtypes([GObject.TYPE_INT]);
            drop.connect('enter', (target, x, y) => {
                setDropHint(row, y);
                return Gdk.DragAction.MOVE;
            });
            drop.connect('motion', (target, x, y) => {
                setDropHint(row, y);
                return Gdk.DragAction.MOVE;
            });
            drop.connect('leave', () => {
                clearDropHint(row);
            });
            drop.connect('drop', (target, value, x, y) => {
                clearDropHint(row);
                return handleDrop(index, row, y);
            });
            row.add_controller(drop);

            // Enabled switch on the row itself, so which servers are on is
            // visible without expanding anything.
            const enabledSw = new Gtk.Switch({
                active: entry.enabled,
                tooltip_text: 'Show a panel icon and poll this server',
                valign: Gtk.Align.CENTER,
            });
            enabledSw.connect('notify::active', () => {
                entry.enabled = enabledSw.get_active();
                flushPersist();
            });
            row.add_suffix(enabledSw);

            // Delete button on the right.
            // Gtk.Button.from_icon_name is not a constructor in this GJS
            // build, so use the icon_name property.
            const deleteBtn = new Gtk.Button({
                icon_name: 'user-trash-symbolic',
                tooltip_text: 'Remove server',
            });
            deleteBtn.add_css_class('flat');
            deleteBtn.connect('clicked', () => remove(index));
            row.add_suffix(deleteBtn);
            row.add_suffix(warnBadge);

            // The row header and subtitle mirror the name and URL. The list
            // is not re-rendered mid-edit (that would rebuild the row and
            // drop focus), so the header is updated in place here instead.
            const refreshHeader = () => {
                row.title = (!entry.name && !entry.url) ? 'New server'
                    : displayName(entry);
                row.subtitle = entry.url;
            };

            const nameRow = new Adw.EntryRow({ title: 'Name', text: entry.name });
            nameRow.connect('changed', () => {
                entry.name = nameRow.get_text();
                refreshHeader();
                persist();
            });
            row.add_row(nameRow);

            const urlRow = new Adw.EntryRow({ title: 'URL', text: entry.url });
            urlRow.connect('changed', () => {
                const text = urlRow.get_text();
                entry.url = text;
                refreshHeader();
                warnBadge.set_visible(isPlaintextRemote(text));
                // inline validation: error styling when the text is present
                // but libsoup cannot parse it
                if (text !== '' && !urlParses(text))
                    urlRow.add_css_class('error');
                else
                    urlRow.remove_css_class('error');
                persist();
            });
            row.add_row(urlRow);

            row.add_row(this._makeKeyRow(entry, extPath, keyFlushes));

            // One info row explains the three command rows below it (what
            // sharing is here, what the status command must print). Adw.ActionRow's
            // title and subtitle labels both wrap, so the sentence stays
            // readable when narrow.
            row.add_row(new Adw.ActionRow({
                title: 'Sharing control (optional)',
                subtitle: 'Scripts the menu runs to allow, block, and '
                    + 'check access to this server.',
            }));

            // Sharing commands: optional, per server. Stored as
            // shareStart/shareStop/shareStatus on the entry.
            const commandRow = (field, title, subtitle) => {
                const r = new Adw.EntryRow({ title, text: entry[field] || '' });
                // subtitle is a GObject property here; there is no
                // set_subtitle() method in this GJS build
                r.subtitle = subtitle;
                r.connect('changed', () => {
                    entry[field] = r.get_text();
                    persist();
                });
                return r;
            };
            row.add_row(commandRow('shareStart', 'Allow command',
                'Runs to allow sharing, e.g. ~/bin/llama-share-enable.sh'));
            row.add_row(commandRow('shareStop', 'Block command',
                'Runs to block sharing, e.g. ~/bin/llama-share-disable.sh'));
            row.add_row(commandRow('shareStatus', 'Status command',
                'Runs to check sharing state; prints off/blocked or '
                + 'on/allowed, or exit 0 for on. E.g. '
                + '~/bin/llama-share-status.sh'));

            return row;
        };

        const renderServers = () => {
            // Remove rows through the group, not the widget. Two traps hit
            // headlessly on GNOME 48 / libadwaita 1.7: GtkWidget.destroy()
            // does not exist in this GJS build (the TypeError was swallowed
            // and add/move/remove looked dead), and a bare unparent() desyncs
            // the group's listbox so the next add() fails an insert_after
            // assertion. AdwPreferencesGroup.remove() is the public way out.
            for (const r of serverRows)
                serverGroup.remove(r);
            serverRows = [];
            // Take the add button out so it can be re-appended below the rows
            // and stay last.
            if (addBtn.get_parent())
                serverGroup.remove(addBtn);
            servers.forEach((entry, index) => {
                const row = buildServerRow(entry, index);
                if (entry.id === expandId) {
                    row.set_expanded(true);
                    expandId = null;
                }
                serverRows.push(row);
                serverGroup.add(row);
            });
            serverGroup.add(addBtn);
        };
        renderServers();

        // No General group: poll seconds is deliberately not in the dialog
        // (with the event stream connected it is only a backstop). The
        // poll-seconds key stays in the schema, settable via dconf.

        // No project-link footer: the Extensions app already shows a native
        // Website button next to Settings, driven by the metadata.json url.

        window.add(page);
    }

    // A password entry row bound to one server's keyring slot. Populated
    // asynchronously; writes are debounced, and the programmatic fill does
    // not trigger a redundant write.
    //
    // After every successful write the key-generation counter is bumped
    // (config.js bumpKeyGeneration): the Secret Service gives the shell no
    // change signal, and the counter is how the prefs process tells the
    // shell to drop its keyring cache and re-poll.
    //
    // pendingFlushes is the window-level list the close flush drains, so a
    // key typed within the debounce window of closing the dialog still lands.
    _makeKeyRow(entry, extPath, pendingFlushes) {
        const row = this._makePasswordRow('API key');
        let populating = false;
        // Set once the user edits the field, so a slow keyring read landing
        // afterwards does not overwrite what they typed.
        let userTyped = false;
        // Set while an edit has not been written yet, so the close flush
        // only fires for rows with something pending.
        let dirty = false;
        let debounceId = 0;
        getKey(entry.keySlot, key => {
            if (userTyped)
                return;
            if (key) {
                populating = true;
                row.set_text(key);
                populating = false;
            }
        });
        const writeNow = () => {
            if (debounceId) {
                GLib.source_remove(debounceId);
                debounceId = 0;
            }
            dirty = false;
            setKey(entry.keySlot, row.get_text(), ok => {
                if (ok)
                    bumpKeyGeneration(extPath);
            });
        };
        row.connect('changed', () => {
            if (populating)
                return;
            userTyped = true;
            dirty = true;
            if (debounceId)
                GLib.source_remove(debounceId);
            debounceId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 400, () => {
                debounceId = 0;
                writeNow();
                return false;
            });
        });
        pendingFlushes.push(() => {
            if (dirty)
                writeNow();
        });
        return row;
    }

    // Adw.PasswordEntryRow exists from libadwaita 1.1 (GNOME 43). On older
    // shells fall back to a plain EntryRow with password input purpose.
    _makePasswordRow(title) {
        if (typeof Adw.PasswordEntryRow === 'function')
            return new Adw.PasswordEntryRow({ title });
        const row = new Adw.EntryRow({ title });
        try {
            row.set_input_purpose(Adw.EntryRowInputPurpose.PASSWORD);
        } catch (e) {
            // input purpose not available; the text will be visible, which is
            // a cosmetic regression on very old shells but not a failure
        }
        return row;
    }
}