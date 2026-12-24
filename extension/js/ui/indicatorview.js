// The panel button and menu of one server: the name, status, warning and
// approve rows, the per-model blocks, the badges and the icon.
// The status controller keeps the state and decides when the view changes.
// UI module: it builds Shell widgets, so the gjs harness cannot load it and
// tests must not import it.
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import { gettext as _ }
    from 'resource:///org/gnome/shell/extensions/extension.js';
import { displayName, isPlaintextRemote } from '../io/config.js';
import { isHttpsUrl, tlsCertReason } from '../state/trust.js';
import { makeButton, makeDataRow, makeWarningRow, makeUnloadChip,
         DATA_ROW_STYLE } from './widgets.js';

// The name row's label style (bold, not the item: font-weight on the item
// would only inherit, and the theme's own rule on the label would beat it).
// While the gate blocks, the name grays out: #9a9996 is a legacy GTK
// gray that reads as dimmed on light and dark alike; the bundled themes
// define no named colors to reference instead.
const NAME_STYLE_NORMAL = 'font-weight: bold;';
const NAME_STYLE_BLOCKED = 'font-weight: bold; color: #9a9996;';

export class IndicatorView {
    // statusKey identifies the button in the panel for the manager and for
    // this view's teardown; the sharing controller builds the sharing rows
    // into this menu; log and stopped are the indicator's journal and
    // lifecycle flag.
    constructor({ entry, serverUrl, statusKey, mgr, sharing, log, stopped,
                  onApprove, onUnload }) {
        this._entry = entry;
        this._serverUrl = serverUrl;
        this._statusKey = statusKey;
        this._mgr = mgr;
        this._sharing = sharing;
        this._log = log;
        this._stopped = stopped;
        this._onApprove = onApprove;
        this._onUnload = onUnload;
        // The menu rows for the running models (one group per model, the
        // single-model case included), managed by _syncBlockRows.
        this._blockItems = [];
        this._icons = {};
        this._iconState = null;
        this._sig = null;
        this._handlers = [];
        this._build();
    }

    get button() {
        return this._button;
    }

    _build() {
        const label = displayName(this._entry);
        const { button, icon } = makeButton(label);
        this._button = button;
        this._icon = icon;

        const menu = button.menu;
        this._menu = menu;

        this._nameItem = makeDataRow(label);
        this._nameItem.style = DATA_ROW_STYLE + ' margin-top: 6px;';
        this._nameItem.label.style = NAME_STYLE_NORMAL;
        this._statusItem = makeDataRow('');
        this._warningItem = null;
        this._tlsWarnItem = null;
        this._tlsWarnLabel = null;
        this._approveItem = null;
        if (isPlaintextRemote(this._serverUrl)) {
            this._warningItem = makeWarningRow(_('Unencrypted')).item;

            // The blocked state's action: a normal clickable menu item (like
            // Unload/Open Web UI), shown only while the gate blocks. It
            // opens the approval dialog; confirming adds the host to
            // trusted-hosts, which rebuilds the panel unblocked. Built
            // hidden: arming the block needs the key state, which only the
            // first poll's key read resolves. The margin-bottom keeps the
            // same gap to the separator the warning row left.
            this._approveItem = new PopupMenu.PopupMenuItem(_('Approve route'));
            this._approveItem.style = 'margin-bottom: 6px;';
            this._on(this._approveItem, 'activate',
                () => this._onApprove('plain'));
            this._approveItem.actor.visible = false;
        } else if (isHttpsUrl(this._serverUrl)) {
            // An endorsement covers an unknown CA only. Expired and hostname
            // mismatch keep this row until the certificate is fixed.
            const tlsWarn = makeWarningRow('');
            this._tlsWarnItem = tlsWarn.item;
            this._tlsWarnLabel = tlsWarn.label;
            this._tlsWarnItem.actor.visible = false;

            this._approveItem = new PopupMenu.PopupMenuItem(_('Approve route'));
            this._approveItem.style = 'margin-bottom: 6px;';
            this._on(this._approveItem, 'activate',
                () => this._onApprove('tls'));
            this._approveItem.actor.visible = false;
        }
        this._statusItem.style = DATA_ROW_STYLE
            + (this._warningItem || this._tlsWarnItem
                ? '' : ' margin-bottom: 6px;');

        menu.addMenuItem(this._nameItem);
        menu.addMenuItem(this._statusItem);
        if (this._warningItem)
            menu.addMenuItem(this._warningItem);
        if (this._tlsWarnItem)
            menu.addMenuItem(this._tlsWarnItem);
        if (this._approveItem)
            menu.addMenuItem(this._approveItem);

        this._sep1 = new PopupMenu.PopupSeparatorMenuItem();
        menu.addMenuItem(this._sep1);

        // Sharing rows: a toggle row when the entry carries a status command
        // plus stop and start, otherwise up to two action rows.
        this._sharing.build(menu);

        // Unloading lives on the per-model chips, so the action group
        // keeps the route-level actions only.

        this._open = new PopupMenu.PopupMenuItem(_('Open Web UI'));
        this._on(this._open, 'activate', () => {
            // Throws when no application handles the URI.
            try {
                Gio.AppInfo.launch_default_for_uri(`${this._serverUrl}/ui`, null);
            } catch (e) {
                logError(e, 'llama-swap-indicator open');
            }
        });
        menu.addMenuItem(this._open);

        this._sep2 = new PopupMenu.PopupSeparatorMenuItem();
        menu.addMenuItem(this._sep2);

        // "Add server…" is deliberately not here: "Settings" already opens
        // the prefs, which is the short path to that. The
        // no-servers configure menu offers both.
        this._settings = new PopupMenu.PopupMenuItem(_('Settings'));
        this._on(this._settings, 'activate',
            () => this._mgr.openPreferences());
        menu.addMenuItem(this._settings);

        // default icon so the panel button is never blank before the first
        // poll completes
        this.setIcon('idle');
        // Sets the status row's gap for the (initially hidden) certificate
        // warning row, the same job the warning item does at build above.
        this.syncTlsBadge(null, false);
    }

    _on(item, signal, cb) {
        this._handlers.push([item, item.connect(signal, cb)]);
    }

    // Apply the rendered rows. Serialize the whole rows object: every
    // field, present and future, participates in the skip, so a new field
    // cannot silently fail to redraw. The rows are plain data;
    // serialization is deterministic. The pending-unload set joins the
    // signature because it changes how a chip renders without any change
    // to the rows themselves.
    applyRows(rows, unloading) {
        if (this._stopped())
            return;
        const sig = JSON.stringify(rows)
            + '|' + [...unloading].sort().join(',');
        if (sig === this._sig)
            return;
        this._sig = sig;
        if (rows.blocks) {
            // Every block header reads "Name: model", so the separate
            // server-name row hides.
            this._nameItem.actor.visible = false;
            this._syncBlockRows(rows.blocks, unloading);
            this._statusItem.actor.visible = false;
            return;
        }
        this._nameItem.actor.visible = true;
        this._nameItem.label.set_text(rows.nameLine);
        this._syncBlockRows([], unloading);
        this._statusItem.actor.visible = true;
        this._statusItem.label.set_text(rows.statusLine);
    }

    // Rebuilt wholesale on every change; the rows signature in applyRows
    // keeps that rare.
    _syncBlockRows(blocks, unloading) {
        const want = blocks || [];
        while (this._blockItems.length > 0)
            this._blockItems.pop().destroy();
        if (!want.length)
            return;
        // The gap the (hidden) status row would have carried, on the last
        // row of the last block; same rule syncTlsBadge applies.
        const gap = !this._warningItem
            && !(this._tlsWarnItem && this._tlsWarnItem.actor.visible);
        let pos = 1;
        const add = item => {
            this._blockItems.push(item);
            this._menu.addMenuItem(item, pos++);
        };
        want.forEach((block, i) => {
            if (i > 0)
                add(new PopupMenu.PopupSeparatorMenuItem());
            // The name row hides in this mode, so the first header takes its
            // top margin.
            const headerRow = makeDataRow(block.header);
            headerRow.label.style = NAME_STYLE_NORMAL;
            if (i === 0)
                headerRow.style = DATA_ROW_STYLE + ' margin-top: 6px;';
            add(headerRow);
            // With two or more live slots the one-row-per-slot lines replace
            // the status line, whose joined text would only repeat them.
            if (!block.sessionRows)
                add(makeDataRow(block.statusLine));
            (block.sessionRows || []).forEach(text =>
                add(makeDataRow(text)));
            add(makeUnloadChip(block.model, block.unloadable,
                unloading.has(block.model),
                m => this._onUnload(m)));
        });
        if (gap && this._blockItems.length) {
            const last = this._blockItems[this._blockItems.length - 1];
            last.style = (last.style || '') + ' margin-bottom: 6px;';
        }
    }

    // The warning row for an approved host whose certificate still carries
    // a problem other than an unknown CA. Driven by the last observed
    // /running handshake, so a certificate that later becomes valid clears
    // the row. No row exists on a plain-HTTP entry (the plaintext badge is
    // a different one) or before the first certificate observation.
    syncTlsBadge(tlsLastErrors, blocked) {
        if (!this._tlsWarnItem)
            return;
        const info = tlsCertReason(tlsLastErrors, _);
        const show = !blocked && Boolean(info.badge);
        if (show)
            this._tlsWarnLabel.set_text(info.badge);
        this._tlsWarnItem.actor.visible = show;
        // A visible row below the status carries the gap to whatever
        // follows; the status row needs its own margin only when nothing
        // does (the blocked state's approve row counts).
        this._statusItem.style = DATA_ROW_STYLE
            + (show || blocked ? '' : ' margin-bottom: 6px;');
    }

    // The blocked state's rows: the approval notice takes the status row's
    // place and replaces the block and warning rows; the name and action
    // rows stay. The name goes gray: the entry is set aside until approved.
    showBlockedState(notice, tlsLastErrors) {
        this._syncBlockRows([], new Set());
        // The multi-model render hides the name row; the blocked state
        // needs it back, naming the server the approval is about.
        this._nameItem.actor.visible = true;
        this._nameItem.label.set_text(displayName(this._entry));
        this._nameItem.label.style = NAME_STYLE_BLOCKED;
        this._statusItem.label.set_text(notice
            || _('This unencrypted network route needs your approval.'));
        if (this._warningItem)
            this._warningItem.actor.visible = false;
        // The blocked state replaces the rows: the certificate warning
        // hides and the status row hands its gap to the approve row.
        this.syncTlsBadge(tlsLastErrors, true);
        if (this._approveItem)
            this._approveItem.actor.visible = true;
        // The status row no longer carries its rendered status, so the next
        // render after the block lifts must not skip on the old signature.
        this._sig = null;
        this.setIcon('blocked');
    }

    // Restore the rows the blocked state replaced.
    restoreRows() {
        this._nameItem.label.style = NAME_STYLE_NORMAL;
        this._statusItem.label.set_text('');
        if (this._warningItem)
            this._warningItem.actor.visible = true;
        if (this._approveItem)
            this._approveItem.actor.visible = false;
    }

    setIcon(state) {
        if (this._stopped())
            return;
        if (this._iconState === state)
            return;
        this._iconState = state;
        // a real state change (idle, down, loading, ready, busy): worth a
        // journal line, unlike the per-minute aging repaint
        this._log(`icon ${state}`);
        const file = GLib.build_filenamev(
            [this._mgr.path, 'icons', `llama-${state}.svg`]);
        if (!this._icons[state])
            this._icons[state] = Gio.FileIcon.new(Gio.File.new_for_path(file));
        this._icon.set_gicon(this._icons[state]);
    }

    // Disconnect handlers before the panel button goes. The menu rows are
    // children of that button and are destroyed with it.
    destroy() {
        for (const [item, id] of this._handlers)
            item.disconnect(id);
        this._handlers = [];
        if (this._button) {
            const area = Main.panel.statusArea;
            if (area && area[this._statusKey] === this._button)
                delete area[this._statusKey];
            this._button.destroy();
            this._button = null;
        }
        this._nameItem = this._statusItem = null;
        this._warningItem = this._tlsWarnItem = this._tlsWarnLabel = null;
        this._approveItem = this._open = this._settings = null;
        this._sep1 = this._sep2 = null;
        this._blockItems = [];
        this._icon = null;
        this._icons = {};
        this._menu = null;
    }
}
