// Sharing control for one server: the toggle or action rows in the menu,
// the status read behind them, and the pending-then-confirm refresh after
// a click. Builds PopupMenu widgets, so like the UI module the gjs harness
// cannot load this and tests must not import it.
import GLib from 'gi://GLib';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import { gettext as _ }
    from 'resource:///org/gnome/shell/extensions/extension.js';
import { sharePlan, shareRowText, shareClickAction, shareToggleAvailable,
         shareStatusAsync, shareRun } from '../io/sharing.js';

// The plan decides which rows exist, the state is the last status read,
// and the timers are the slow 30 s refresh, the ~2 s post-click refresh
// and the failure text's revert. log and stopped are injected: the
// indicator owns the journal prefix and the lifecycle flag.
export class SharingControl {
    constructor(entry, mgr, log, stopped) {
        this._entry = entry;
        this._mgr = mgr;
        this._log = log;
        this._stopped = stopped;
        this._plan = sharePlan(entry);
        this._state = null;
        this._pending = false;
        this._row = null;
        this._stopRow = null;
        this._startRow = null;
        this._timerId = null;
        this._refreshId = null;
        this._switchTimeoutId = null;
        this._failureTimerId = null;
        this._target = null;
        this._failureRow = null;
        this._handlers = [];
    }

    // A toggle row when the entry carries a status command plus stop and
    // start, otherwise up to two action rows.
    build(menu) {
        if (this._plan.kind === 'toggle') {
            this._row = new PopupMenu.PopupMenuItem(shareRowText(null, _));
            this._row.sensitive = false;
            this._stayOpen(this._row, () => this._toggled());
            menu.addMenuItem(this._row);
        } else if (this._plan.kind === 'actions') {
            if (this._plan.stop) {
                this._stopRow =
                    new PopupMenu.PopupMenuItem(_('Block sharing'));
                this._stayOpen(this._stopRow, () => this._run('stop'));
                menu.addMenuItem(this._stopRow);
            }
            if (this._plan.start) {
                this._startRow =
                    new PopupMenu.PopupMenuItem(_('Allow sharing'));
                this._stayOpen(this._startRow, () => this._run('start'));
                menu.addMenuItem(this._startRow);
            }
        }
    }

    // PopupMenuBase closes the menu in an AFTER handler on a menu item's
    // 'activate' signal (GNOME 46-48). Stop that handler for actions whose
    // result should remain visible in the open menu; normal rows keep
    // their usual close.
    _stayOpen(item, cb) {
        const id = item.connect('activate', () => {
            item.stop_emission_by_name('activate');
            cb();
        });
        this._handlers.push([item, id]);
    }

    // The sharing status has its own timers: the initial fill plus a slow
    // per-server 30 s read. It does not ride on the poll loop, so a server
    // that is down still shows its sharing state.
    start() {
        if (this._plan.kind === 'toggle') {
            this._refresh();
            this._timerId = this._mgr.addTimeout(30, () => {
                this._refresh();
                return true;
            });
        }
    }

    stop() {
        this._clearTimer('_timerId');
        this._clearTimer('_refreshId');
        this._clearTimer('_switchTimeoutId');
        this._clearTimer('_failureTimerId');
    }

    destroy() {
        for (const [item, id] of this._handlers)
            item.disconnect(id);
        this._handlers = [];
        this._row = this._stopRow = this._startRow = null;
        this._state = null;
        this._plan = null;
        this._target = null;
        this._failureRow = null;
    }

    _clearTimer(field) {
        if (this[field]) {
            GLib.source_remove(this[field]);
            this[field] = null;
        }
    }

    // Keep the labels and sensitivity in sync, including the pending and
    // command-failure texts. The failure text names no action: nothing
    // ran and the row's state is unchanged.
    _paint() {
        const failedText = this._failureRow
            ? _('Sharing: command failed') : null;
        if (this._row) {
            let text;
            if (this._failureRow === this._row)
                text = failedText;
            else if (this._target === null)
                text = shareRowText(this._state, _);
            else
                text = this._target === 'on'
                    ? _('Sharing: allowing...')
                    : _('Sharing: blocking...');
            this._row.label.set_text(text);
            this._row.sensitive = this._target === null
                && shareToggleAvailable(this._plan, this._state);
        }
        if (this._stopRow)
            this._stopRow.label.set_text(
                this._failureRow === this._stopRow
                    ? failedText : _('Block sharing'));
        if (this._startRow)
            this._startRow.label.set_text(
                this._failureRow === this._startRow
                    ? failedText : _('Allow sharing'));
    }

    // Show the failure text on the row whose command could not be parsed or
    // launched, then repaint after 4 s: long enough to read, short enough
    // not to mask the state.
    _showFailure(row) {
        this._failureRow = row;
        this._paint();
        this._clearTimer('_failureTimerId');
        this._failureTimerId = this._mgr.addTimeout(4, () => {
            this._failureTimerId = null;
            this._failureRow = null;
            if (!this._stopped())
                this._paint();
            return false;
        });
    }

    _scheduleRefresh() {
        if (this._refreshId)
            GLib.source_remove(this._refreshId);
        this._refreshId = this._mgr.addTimeout(2, () => {
            this._refreshId = null;
            this._refresh();
            return false;
        });
    }

    // The pending guard keeps the initial fill, the 30 s timer, and the
    // post-click refresh from overlapping subprocess reads.
    _refresh() {
        if (this._stopped() || this._pending ||
                this._plan.kind !== 'toggle')
            return;
        this._pending = true;
        shareStatusAsync(this._entry, r => {
            this._pending = false;
            if (this._stopped())
                return;
            const state = r ? r.state : null;
            this._state = state;
            if (this._target !== null) {
                if (state === this._target) {
                    this._target = null;
                    this._clearTimer('_switchTimeoutId');
                    this._clearTimer('_refreshId');
                } else if (!this._refreshId) {
                    // The command has not taken effect yet. Keep the row
                    // disabled and try again, rather than allowing a second
                    // click to launch the same command twice.
                    this._scheduleRefresh();
                }
            }
            this._paint();
        });
    }

    // Keep the toggle insensitive until the status command confirms the new
    // state, or for at most 20 s if the new state never appears.
    _toggled() {
        if (this._target !== null)
            return;
        const action = shareClickAction(this._state);
        if (!action || !this._run(action))
            return;
        this._target = action === 'stop' ? 'off' : 'on';
        this._paint();
        this._scheduleRefresh();
        this._switchTimeoutId = this._mgr.addTimeout(20, () => {
            this._switchTimeoutId = null;
            this._target = null;
            this._clearTimer('_refreshId');
            if (!this._stopped())
                this._paint();
            return false;
        });
    }

    // Run the entry's stop or start command through the manager's spawn.
    // shareRun parses the command line (expanding a leading ~) and reports
    // whether it launched; a failure is journaled and shown on the row,
    // never treated as an action in flight.
    _run(which) {
        const ok = shareRun(this._entry, which,
            (cmd, args) => this._mgr.spawn(cmd, args));
        if (!ok) {
            this._log(`sharing ${which} command could not be run`);
            this._showFailure(this._failureRowFor(which));
        }
        return ok;
    }

    // The toggle plan shares one row; the action plan has one per command.
    _failureRowFor(which) {
        if (this._plan.kind === 'toggle')
            return this._row;
        return which === 'stop' ? this._stopRow : this._startRow;
    }
}
