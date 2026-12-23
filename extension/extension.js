// One panel icon and menu per enabled server. Model status comes from the
// event stream; polls reconcile missed events and carry metrics, proxy, and
// errors. Every Soup message is built in js/route.js, which applies the
// trusted-route and certificate gates.

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Soup from 'gi://Soup';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import * as ModalDialog from 'resource:///org/gnome/shell/ui/modalDialog.js';
import * as Dialog from 'resource:///org/gnome/shell/ui/dialog.js';
import { Extension } from 'resource:///org/gnome/shell/extensions/extension.js';
import { readConfig, writeConfig, onChange, displayName, urlParses,
         isPlaintextRemote, readReportedProxyHosts, writeReportedProxyHosts,
         readTlsObservations, writeTlsObservations,
         dispose as disposeConfig } from './js/config.js';
import { getKey, invalidate } from './js/keyring.js';
import { blockDecision, hostFromUrl, isTrusted, trustDialogCopy,
         isHttpsUrl, tlsCertReason, tlsTrustDialogCopy }
    from './js/trust.js';
import { openRequest, tlsPeerState, tlsObservation, classifyTlsFailure }
    from './js/route.js';
import { sharePlan, shareRowText, shareClickAction, shareToggleAvailable,
         shareStatusAsync, shareRun } from './js/sharing.js';
import { runningInfo, httpStatusInfo, metricsInfo, nextStatus,
         nextStreamStatus, statusRows, touch, pollIntervalSec,
         PollGate } from './js/pollstate.js';
import { inflightUpdate, ModelStatusTracker, modelStatusShapeOk }
    from './js/streamstate.js';
import { EventStream } from './js/stream.js';
import { LogStream } from './js/logstream.js';
import { logState } from './js/logstate.js';
import { unloadChip, pruneUnloading } from './js/unloadstate.js';

const NAME = 'llama-swap-indicator';

// Activity and in-flight events are rate-limited; supersession makes
// dropped triggers harmless, since the next attempt reads the freshest
// state anyway. Model-status snapshots bypass the limit: each accepted
// snapshot applies directly and reconciles with one poll, so a rapid
// stopping-to-stopped pair is never dropped.
const TRIGGER_MIN_INTERVAL_SEC = 1;

// The name row's label style (bold, not the item: font-weight on the item
// would only inherit, and the theme's own rule on the label would beat it).
// While the gate blocks, the name grays out: #9a9996 is the theme's own
// insensitive text color, so it reads as dimmed on light and dark alike.
const NAME_STYLE_NORMAL = 'font-weight: bold;';
const NAME_STYLE_BLOCKED = 'font-weight: bold; color: #9a9996;';

// The per-model Unload chip: a self-highlighting pill (the theme's row
// highlight would light the whole row); the translucent gray adapts to theme.
const CHIP_STYLE = 'padding: 2px 18px; border-radius: 9999px;'
    + ' background-color: rgba(128, 128, 128, 0.2);'
    + ' border: 1px solid rgba(128, 128, 128, 0.45);';
const CHIP_HOVER_STYLE = 'padding: 2px 18px; border-radius: 9999px;'
    + ' background-color: rgba(128, 128, 128, 0.38);'
    + ' border: 1px solid rgba(128, 128, 128, 0.6);';
// Loading and unloading show the chip disabled rather than absent, so the
// block keeps one shape and the menu does not jump when the model is ready.
const CHIP_DISABLED_STYLE = 'padding: 2px 18px; border-radius: 9999px;'
    + ' background-color: rgba(128, 128, 128, 0.1);'
    + ' border: 1px solid rgba(128, 128, 128, 0.25);';
const CHIP_DISABLED_LABEL_STYLE = 'color: #9a9996;';

// PopupMenuBase closes the menu in an AFTER handler on a menu item's
// 'activate' signal (GNOME 46-48). Stop that handler for actions whose result
// should remain visible in the open menu; normal rows keep their usual close.
function connectStayOpen(item, activate) {
    return item.connect('activate', () => {
        item.stop_emission_by_name('activate');
        activate();
    });
}

// Center the dropdown on the orb; BoxPointer clamps it at screen edges.
function makeButton(label) {
    const button = new PanelMenu.Button(0.5, label, false);
    const icon = new St.Icon({ icon_size: 16 });
    button.add_child(icon);
    return { button, icon };
}

// ---- one server ----------------------------------------------------------

class ServerIndicator {
    constructor(mgr, entry) {
        this._mgr = mgr;
        this._entry = entry;
        this._serverUrl = (entry.url || '').replace(/\/+$/, '');
        this.statusKey = `${NAME}:${entry.id}`;
        this._failStreak = 0;
        // The event stream is the immediate source for the model state:
        // its snapshots apply directly, and polls reconcile what they miss.
        this._stream = null;
        this._streamDisabled = false;
        this._modelStatusShapeOk = true;
        this._snapshots = new ModelStatusTracker();
        this._inflightIds = new Set();
        this._repaintId = null;
        // One log stream per ready model, keyed by model id: a missing or
        // rejected log connection for one model must not disable another's.
        this._logStreams = new Map();
        // Per-slot live signals (parallel sessions are parallel slots):
        // "model|slot id" -> { model, phase, progress, rate, at }. The model
        // is part of the key because two models can each have a slot 0.
        // Cleared when no model is busy.
        this._liveSlots = new Map();
        // The menu rows for the running models (one group per model, the
        // single-model case included), managed by _syncBlockRows.
        this._blockItems = [];
        // the last derived status (pollstate.js): prev for the next poll's
        // activity transitions, and the source for the unload model
        this._status = null;
        this._icons = {};
        // Sharing control: the plan decides which rows exist, the
        // state is the last status read, and the two timers are the slow 30 s
        // refresh plus the ~2 s post-click refresh.
        this._sharePlan = sharePlan(entry);
        this._shareState = null;
        this._sharePending = false;
        this._shareRow = null;
        this._shareId = null;
        this._shareStopRow = null;
        this._shareStopId = null;
        this._shareStartRow = null;
        this._shareStartId = null;
        this._shareTimerId = null;
        this._shareRefreshId = null;
        this._shareSwitchTimeoutId = null;
        this._shareTargetState = null;
        this._sep1 = null;
        this._sep2 = null;
        this._openId = null;
        this._settingsId = null;
        this._stopped = false;
        // _unloadPending serializes the unload POSTs (the shared session's
        // timeout swap is only race-free with one in flight); _unloading marks
        // the models whose chip reads "Unloading ..." until the server drops them.
        this._unloadPending = false;
        this._unloading = new Set();
        this._sig = null;
        // Trusted-route gate state: _blocked is the rendered state (the
        // decision itself is re-resolved per poll, never cached);
        // _proxyRecorded shadows the reported-proxy-hosts entry this
        // indicator last wrote, so only real transitions touch dconf.
        this._blocked = false;
        this._proxyRecorded = undefined;
        this._loggedProxyHosts = new Set();
        // Certificate-gate state: _blockedKind tells the two gates apart
        // (the plaintext block lifts in place when the key is removed; the
        // certificate block lifts only on a rebuild, because re-evaluating
        // it needs a fresh handshake). _tlsLastErrors is the certificate
        // flags of the last observed /running handshake, and _tlsIssue the
        // details of the block that tripped it, for the approval dialog.
        // _tlsRecorded shadows the last tls-observations record this
        // indicator wrote (serialized), so only real changes touch dconf.
        this._blockedKind = 'plain';
        this._tlsLastErrors = null;
        this._tlsIssue = null;
        this._tlsRecorded = undefined;
        this._loggedRedirectHosts = new Set();
        // Polling: the gate tags attempts and supersedes them when a
        // snapshot applies; the heartbeat keeps the loop alive; the last
        // trigger rate-limits event polls.
        this._pollGate = new PollGate();
        this._heartbeatId = null;
        this._heartbeatInterval = null;
        this._lastTriggerAt = null;
        // one session for this server's polling; the short 2 s timeout
        // keeps a dead server from stalling the chain and backs it off quickly
        this._session = new Soup.Session();
        this._session.timeout = 2;
        this._build();
    }

    // The panel button, for the manager's addToStatusArea. A getter keeps
    // the field private while giving the manager a public name.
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

        this._readOnly = { activate: false, can_focus: false, hover: false };
        this._dataRowStyle = 'padding-top: 2px; padding-bottom: 2px;';
        this._nameItem = this._makeDataRow(label);
        this._nameItem.style = this._dataRowStyle + ' margin-top: 6px;';
        this._nameItem.label.style = NAME_STYLE_NORMAL;
        this._statusItem = this._makeDataRow('');
        this._warningItem = null;
        this._tlsWarnItem = null;
        this._tlsWarnLabel = null;
        this._approveItem = null;
        this._approveId = null;
        if (isPlaintextRemote(this._serverUrl)) {
            this._warningItem = this._makeWarningRow('Unencrypted').item;

            // The blocked state's action: a normal clickable menu item (like
            // Unload/Open Web UI), shown only while the gate blocks. It
            // opens the approval dialog; confirming adds the host to
            // trusted-hosts, which rebuilds the panel unblocked. Built
            // hidden: arming the block needs the key state, which only the
            // first poll's key read resolves. The margin-bottom keeps the
            // same gap to the separator the warning row left.
            this._approveItem = new PopupMenu.PopupMenuItem('Approve route');
            this._approveItem.style = 'margin-bottom: 6px;';
            this._approveId = this._approveItem.connect('activate',
                () => this._openTrustDialog());
            this._approveItem.actor.visible = false;
        } else if (isHttpsUrl(this._serverUrl)) {
            // An endorsement covers an unknown CA only. Expired and hostname
            // mismatch keep this row until the certificate is fixed.
            const tlsWarn = this._makeWarningRow('');
            this._tlsWarnItem = tlsWarn.item;
            this._tlsWarnLabel = tlsWarn.label;
            this._tlsWarnItem.actor.visible = false;

            this._approveItem = new PopupMenu.PopupMenuItem('Approve route');
            this._approveItem.style = 'margin-bottom: 6px;';
            this._approveId = this._approveItem.connect('activate',
                () => this._openTlsTrustDialog());
            this._approveItem.actor.visible = false;
        }
        this._statusItem.style = this._dataRowStyle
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
        if (this._sharePlan.kind === 'toggle') {
            this._shareRow = new PopupMenu.PopupMenuItem(shareRowText(null));
            this._shareRow.sensitive = false;
            this._shareId = connectStayOpen(this._shareRow,
                () => this._shareToggled());
            menu.addMenuItem(this._shareRow);
        } else if (this._sharePlan.kind === 'actions') {
            if (this._sharePlan.stop) {
                this._shareStopRow = new PopupMenu.PopupMenuItem('Block sharing');
                this._shareStopId = connectStayOpen(this._shareStopRow,
                    () => this._shareRun('stop'));
                menu.addMenuItem(this._shareStopRow);
            }
            if (this._sharePlan.start) {
                this._shareStartRow = new PopupMenu.PopupMenuItem('Allow sharing');
                this._shareStartId = connectStayOpen(this._shareStartRow,
                    () => this._shareRun('start'));
                menu.addMenuItem(this._shareStartRow);
            }
        }

        // No "Unload model" row here any more: unloading lives on the
        // per-model chips, and the action group keeps the route-level
        // actions only.

        this._open = new PopupMenu.PopupMenuItem('Open Web UI');
        this._openId = this._open.connect('activate', () => {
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
        // no-servers configure menu still offers both.
        this._settings = new PopupMenu.PopupMenuItem('Settings');
        this._settingsId = this._settings.connect('activate',
            () => this._mgr.openPreferences());
        menu.addMenuItem(this._settings);

        // default icon so the panel button is never blank before the first
        // poll completes
        this._iconFor('idle');
        // Sets the status row's gap for the (initially hidden) certificate
        // warning row, the same job the warning item does at build above.
        this._syncTlsBadge();
    }

    start() {
        // The heartbeat keeps the loop alive on its own; the first poll is
        // fired immediately so the rows fill in at once.
        this._retuneHeartbeat();
        this._pollOnce();
        // The sharing status has its own timers: the initial fill
        // plus a slow per-server 30 s read. It does not ride on the poll
        // loop, so a server that is down still shows its sharing state.
        if (this._sharePlan.kind === 'toggle') {
            this._refreshShare();
            this._shareTimerId = this._mgr.addTimeout(30, () => {
                this._refreshShare();
                return true;
            });
        }
        // Repaint timer: ages the "last activity" text between polls without
        // a network round trip. Needed because the stream backstop poll can
        // be a minute wide while the rows still age every minute.
        this._repaintId = this._mgr.addTimeout(15, () => {
            this._repaint();
            return true;
        });
        // The event stream: one SSE connection per server. While it
        // is connected the poll interval becomes a slow backstop (see
        // _retuneHeartbeat); without it the polling behaves as configured.
        if (this._serverUrl && urlParses(this._serverUrl))
            this._startStream();
    }

    stop() {
        this._stopped = true;
        if (this._heartbeatId) {
            GLib.source_remove(this._heartbeatId);
            this._heartbeatId = null;
        }
        if (this._shareTimerId) {
            GLib.source_remove(this._shareTimerId);
            this._shareTimerId = null;
        }
        if (this._shareRefreshId) {
            GLib.source_remove(this._shareRefreshId);
            this._shareRefreshId = null;
        }
        if (this._shareSwitchTimeoutId) {
            GLib.source_remove(this._shareSwitchTimeoutId);
            this._shareSwitchTimeoutId = null;
        }
        if (this._repaintId) {
            GLib.source_remove(this._repaintId);
            this._repaintId = null;
        }
        if (this._stream) {
            this._stream.stop();
            this._stream = null;
        }
        this._stopLogs();
    }

    // Disconnect handlers before the panel button goes. The menu rows are
    // children of that button and are destroyed with it.
    destroy() {
        this.stop();
        if (this._session) {
            this._session.abort();
            this._session = null;
        }
        if (this._shareRow && this._shareId)
            this._shareRow.disconnect(this._shareId);
        if (this._shareStopRow && this._shareStopId)
            this._shareStopRow.disconnect(this._shareStopId);
        if (this._shareStartRow && this._shareStartId)
            this._shareStartRow.disconnect(this._shareStartId);
        if (this._open && this._openId)
            this._open.disconnect(this._openId);
        if (this._settings && this._settingsId)
            this._settings.disconnect(this._settingsId);
        if (this._approveItem && this._approveId)
            this._approveItem.disconnect(this._approveId);
        if (this._button) {
            const area = Main.panel.statusArea;
            if (area && area[this.statusKey] === this._button)
                delete area[this.statusKey];
            this._button.destroy();
            this._button = null;
        }
        this._shareRow = this._shareStopRow = this._shareStartRow = null;
        this._shareId = this._shareStopId = this._shareStartId = null;
        this._open = this._settings = this._approveItem = null;
        this._openId = this._settingsId = this._approveId = null;
        this._warningItem = this._tlsWarnItem = this._tlsWarnLabel = null;
        this._statusItem = this._nameItem = this._sep1 = this._sep2 = null;
        this._icon = null;
        this._icons = {};
        this._menu = null;
        this._status = null;
        this._shareState = null;
        this._sharePlan = null;
        this._shareTargetState = null;
    }

    // ---- plumbing --------------------------------------------------------

    // A network failure throws. An HTTP status, including 401 and 403, comes
    // back from msg.get_status() and is not an error.
    _httpGet(url, key, cb) {
        const req = openRequest('GET', url, key, this._mgr.trustedHosts);
        if (this._refuseRoute(req.blocked))
            return;
        if (!req.message) {
            cb(new Error('invalid URL: ' + url), null, 0, null);
            return;
        }
        const msg = req.message;
        this._session.send_and_read_async(msg, GLib.PRIORITY_DEFAULT, null,
            (src, result) => {
                let err = null;
                let body = null;
                try {
                    const bytes = this._session.send_and_read_finish(result);
                    body = bytes ? new TextDecoder().decode(bytes.get_data())
                                 : '';
                } catch (e) {
                    err = e;
                }
                cb(err, body, msg.get_status(), tlsPeerState(msg));
            });
    }

    // Unload one model by id from its chip. The chip reads "Unloading ..."
    // from the click until the server drops the model, the sharing toggle's
    // pending-then-confirm pattern applied per model.
    _unloadModel(model) {
        if (!model || this._unloadPending)
            return;
        this._unloading.add(model);
        this._render();
        const url = `${this._serverUrl}/api/models/unload/` +
            encodeURIComponent(model);
        this._unloadPending = true;
        // Give the async keyring read a longer window (5 s) than the 2 s
        // poll timeout; the re-entry guard above blocks a racing second click.
        getKey(this._entry.keySlot, key => {
            if (this._stopped) {
                this._abortUnload(model);
                return;
            }
            // The gate applies to the unload POST like every other send: a
            // blocked entry gets no traffic and keeps the blocked state.
            const req = openRequest('POST', url, key, this._mgr.trustedHosts);
            if (this._refuseRoute(req.blocked)) {
                this._abortUnload(model);
                return;
            }
            if (!req.message) {
                // unparseable server url; nothing sane to send
                this._abortUnload(model);
                return;
            }
            const msg = req.message;
            const prev = this._session.timeout;
            this._session.timeout = 5;
            this._session.send_and_read_async(msg, GLib.PRIORITY_DEFAULT, null,
                (src, result) => {
                    this._unloadPending = false;
                    // stop() can drop the session before this lands; only
                    // touch it while one is around
                    let ok = true;
                    if (this._session) {
                        this._session.timeout = prev;
                        try {
                            this._session.send_and_read_finish(result);
                            if (msg.get_status() < 200
                                    || msg.get_status() >= 300)
                                ok = false;
                        } catch (e) {
                            ok = false;
                            logError(e, 'llama-swap-indicator unload');
                        }
                    }
                    // Put the chip back if the unload did not take; a
                    // successful one is confirmed by the model leaving.
                    if (!ok)
                        this._abortUnload(model);
                    if (!this._stopped)
                        // Re-poll so the rows reflect the unload.
                        this._mgr.addTimeout(1, () => {
                            this._pollOnce();
                            return false;
                        });
                });
        });
    }

    // Clear a pending unload that could not be sent or did not take, so its
    // chip returns to "Unload <model>" and the user can retry.
    _abortUnload(model) {
        this._unloadPending = false;
        this._unloading.delete(model);
        if (!this._stopped)
            this._render();
    }

    _pruneUnloading() {
        if (!this._unloading.size)
            return;
        this._unloading = pruneUnloading(this._status?.models || [],
            this._unloading);
    }

    // ---- sharing control -------------------------------------------------

    // Keep the label and sensitivity in sync, including while a toggle is
    // waiting for its target state to appear.
    _paintShareRow() {
        if (!this._shareRow)
            return;
        this._shareRow.label.set_text(this._shareTargetState === null
            ? shareRowText(this._shareState)
            : this._shareTargetState === 'on'
                ? 'Sharing: allowing...'
                : 'Sharing: blocking...');
        this._shareRow.sensitive = this._shareTargetState === null
            && shareToggleAvailable(this._sharePlan, this._shareState);
    }

    _scheduleShareRefresh() {
        if (this._shareRefreshId)
            GLib.source_remove(this._shareRefreshId);
        this._shareRefreshId = this._mgr.addTimeout(2, () => {
            this._shareRefreshId = null;
            this._refreshShare();
            return false;
        });
    }

    // The pending guard keeps the initial fill, the 30 s timer, and the
    // post-click refresh from overlapping subprocess reads.
    _refreshShare() {
        if (this._stopped || this._sharePending ||
                this._sharePlan.kind !== 'toggle')
            return;
        this._sharePending = true;
        shareStatusAsync(this._entry, r => {
            this._sharePending = false;
            if (this._stopped)
                return;
            const state = r ? r.state : null;
            this._shareState = state;
            if (this._shareTargetState !== null) {
                if (state === this._shareTargetState) {
                    this._shareTargetState = null;
                    if (this._shareSwitchTimeoutId) {
                        GLib.source_remove(this._shareSwitchTimeoutId);
                        this._shareSwitchTimeoutId = null;
                    }
                    if (this._shareRefreshId) {
                        GLib.source_remove(this._shareRefreshId);
                        this._shareRefreshId = null;
                    }
                } else if (!this._shareRefreshId) {
                    // The command has not taken effect yet. Keep the row
                    // disabled and try again, rather than allowing a second
                    // click to launch the same command twice.
                    this._scheduleShareRefresh();
                }
            }
            this._paintShareRow();
        });
    }

    // Keep the toggle insensitive until the status command confirms the new
    // state, or for at most 20 s if the command fails or status stays stale.
    _shareToggled() {
        if (this._shareTargetState !== null)
            return;
        const action = shareClickAction(this._shareState);
        if (!action || !this._shareRun(action))
            return;
        this._shareTargetState = action === 'stop' ? 'off' : 'on';
        this._paintShareRow();
        this._scheduleShareRefresh();
        this._shareSwitchTimeoutId = this._mgr.addTimeout(20, () => {
            this._shareSwitchTimeoutId = null;
            this._shareTargetState = null;
            if (this._shareRefreshId) {
                GLib.source_remove(this._shareRefreshId);
                this._shareRefreshId = null;
            }
            if (!this._stopped)
                this._paintShareRow();
            return false;
        });
    }

    // Run the entry's stop or start command through the manager's spawn.
    // shareRun parses the command line (expanding a leading ~) and reports
    // whether anything was actually run.
    _shareRun(which) {
        return shareRun(this._entry, which,
            (cmd, args) => this._mgr.spawn(cmd, args));
    }

    // ---- polling ---------------------------------------------------------

    // One independent poll attempt, tagged with the current generation: a
    // newer attempt supersedes an older one, so late callbacks of a
    // superseded attempt never apply. The loop does not depend on an
    // attempt completing; the heartbeat keeps firing.
    _pollOnce() {
        if (this._stopped)
            return;
        const gen = this._pollGate.begin();
        const url = this._serverUrl;
        if (!url) {
            this._apply({ kind: 'unconfigured' });
            return;
        }
        if (!urlParses(url)) {
            this._failStreak++;
            this._apply({ kind: 'bad-url' });
            return;
        }
        // The API key comes from the Secret Service for this server's slot,
        // read async and cached, so a poll does not hit D-Bus every time.
        getKey(this._entry.keySlot, key => {
            if (this._stopped || !this._pollGate.current(gen))
                return;
            // The decision needs key presence, so it runs inside the read.
            if (blockDecision(url, Boolean(key),
                    this._mgr.trustedHosts).blocked) {
                this._enterBlocked();
                return;
            }
            if (this._blocked) {
                if (this._blockedKind !== 'plain')
                    return;
                this._exitBlocked();
            }
            this._httpGet(url + '/running', key, (err, body, status, tls) => {
                if (this._stopped || !this._pollGate.current(gen))
                    return;
                this._failStreak = err ? this._failStreak + 1 : 0;
                // The server route's certificate state, accepted or not:
                // drives the menu warning badge, and the observation cache
                // the settings row badge and approval dialog read.
                if (tls) {
                    this._tlsLastErrors = tls.errors;
                    this._syncTlsRecord(tls.errors, tls.cert, tls.host);
                }
                if (err) {
                    const verdict = classifyTlsFailure(tls, url,
                        this._mgr.trustedHosts);
                    if (verdict.kind === 'block') {
                        this._enterTlsBlocked(tls);
                        return;
                    }
                    if (verdict.kind === 'redirect-reject')
                        this._logRedirectReject(verdict.host);
                    this._apply({ kind: 'down', url });
                    return;
                }
                const statusInfo = httpStatusInfo(status);
                if (statusInfo) {
                    if (statusInfo.kind === 'auth') {
                        // The key may have been replaced in the prefs process
                        // since this one cached it; drop this slot's cache so
                        // the next poll re-reads it and recovers without a
                        // toggle.
                        invalidate(this._entry.keySlot);
                    }
                    this._apply(statusInfo);
                    return;
                }
                // A 2xx body decides; an unparseable body reads as idle, as
                // it always has.
                let info = runningInfo(body) || { kind: 'idle' };
                if (info.kind !== 'models') {
                    // No model runs, so the server reports no proxy: drop
                    // any recorded untrusted proxy host for this entry.
                    this._syncProxyRecord(null);
                    this._apply(info);
                    return;
                }
                // The proxy fallback carries the key, so the gate applies to
                // every reported proxy host; the observation cache holds one
                // host, so the first blocked one in sorted order stands in.
                const proxyBlockedFor = m => Boolean(key) && blockDecision(
                    m.proxy, true, this._mgr.trustedHosts).blocked;
                const blockedHost = info.models
                    .filter(m => m.kind === 'ready' && proxyBlockedFor(m))
                    .map(m => hostFromUrl(m.proxy))[0] || null;
                this._syncProxyRecord(blockedHost);
                // Fetch metrics for ready models through the proxy's /upstream
                // route, falling back to the direct backend port. Loading and
                // unloading models have no proxy yet.
                const readyModels = info.models.filter(m => m.kind === 'ready');
                if (!readyModels.length) {
                    this._apply(info);
                    return;
                }
                let pending = readyModels.length;
                const allDone = () => {
                    if (--pending > 0)
                        return;
                    if (this._stopped || !this._pollGate.current(gen))
                        return;
                    this._apply(info);
                };
                for (const m of readyModels) {
                    const proxyBlocked = proxyBlockedFor(m);
                    const metricsUrl = url + '/upstream/' +
                        m.model.split('/').map(encodeURIComponent).join('/') +
                        '/metrics';
                    this._httpGet(metricsUrl, key, (err2, text) => {
                        if (this._stopped || !this._pollGate.current(gen))
                            return;
                        if (!err2 && typeof text === 'string') {
                            m.metrics = metricsInfo(text);
                            allDone();
                            return;
                        }
                        if (proxyBlocked) {
                            // The fallback would send the key to an untrusted
                            // plaintext host: skip it, metrics stay null.
                            m.metrics = null;
                            allDone();
                            return;
                        }
                        this._httpGet(m.proxy + '/metrics', key,
                            (err3, text3) => {
                                if (this._stopped
                                        || !this._pollGate.current(gen))
                                    return;
                                m.metrics = (!err3 && typeof text3 === 'string')
                                    ? metricsInfo(text3) : null;
                                allDone();
                            });
                    });
                }
            });
        });
    }

    // Re-arm the heartbeat at the interval the state calls for (see
    // pollIntervalSec). Runs after every applied result and on stream state
    // changes; poll results never re-arm the timer itself.
    _retuneHeartbeat() {
        if (this._stopped || this._blocked)
            return;
        const streamOk = Boolean(this._stream) && !this._streamDisabled
            && this._stream.healthy && this._modelStatusShapeOk;
        const models = (this._status && this._status.models) || [];
        const interval = pollIntervalSec(
            models.some(m => m.busy), streamOk,
            this._failStreak, this._mgr.pollSeconds,
            models.some(m => m.kind === 'unloading'));
        if (interval === this._heartbeatInterval)
            return;
        this._heartbeatInterval = interval;
        if (this._heartbeatId)
            GLib.source_remove(this._heartbeatId);
        this._heartbeatId = this._mgr.addTimeout(interval, () => {
            this._pollOnce();
            return true;
        });
    }

    // An event wants a poll now, rate-limited so a burst cannot stack
    // attempts.
    _triggerPoll() {
        if (this._stopped)
            return;
        const now = Date.now() / 1000;
        if (this._lastTriggerAt !== null &&
                now - this._lastTriggerAt < TRIGGER_MIN_INTERVAL_SEC)
            return;
        this._lastTriggerAt = now;
        this._pollOnce();
    }

    // ---- trusted-route gate ----------------------------------------------

    // Keep the reported-proxy observation cache in sync with what the server
    // currently reports: host when an untrusted proxy was skipped, null when
    // it reports none (no model, trusted proxy, or no key). The first call
    // adopts whatever an earlier run recorded, so a stale entry is kept or
    // cleared correctly instead of lingering; after that only real
    // transitions read or write dconf.
    _syncProxyRecord(host) {
        if (this._proxyRecorded === undefined) {
            const map = readReportedProxyHosts(this._mgr.path);
            this._proxyRecorded = typeof map[this._entry.id] === 'string'
                ? map[this._entry.id] : null;
        }
        if (host === this._proxyRecorded)
            return;
        const prev = this._proxyRecorded;
        this._proxyRecorded = host;
        const map = readReportedProxyHosts(this._mgr.path);
        if (host) {
            map[this._entry.id] = host;
            // One journal line per host: a skipped proxy is actionable
            // (approve it in the prefs), not a per-poll diagnostic.
            if (!this._loggedProxyHosts.has(host)) {
                this._loggedProxyHosts.add(host);
                log(`llama-swap-indicator: ${displayName(this._entry)}: `
                    + `skipping untrusted proxy host ${host}; `
                    + 'approve the route in the settings');
            }
        } else if (typeof prev === 'string') {
            delete map[this._entry.id];
        } else {
            return;   // nothing was recorded; no write needed
        }
        writeReportedProxyHosts(this._mgr.path, map);
    }

    // The TLS observation cache: record this entry's last observed
    // certificate state so the settings row can show the same warning and
    // approval dialog the menu shows. Best-effort like the proxy record:
    // write only when the record changes (flags, presenting host, or the
    // certificate details), which also rewrites a record left in an
    // older shape; a record for a removed entry is invisible because
    // prefs builds rows from the server list.
    _syncTlsRecord(flags, cert, host) {
        if (this._tlsRecorded === undefined) {
            const map = readTlsObservations(this._mgr.path);
            const rec = map[this._entry.id];
            this._tlsRecorded = rec ? JSON.stringify(rec) : null;
        }
        const record = tlsObservation(flags, cert, host);
        const json = JSON.stringify(record);
        if (json === this._tlsRecorded)
            return;
        this._tlsRecorded = json;
        const map = readTlsObservations(this._mgr.path);
        map[this._entry.id] = record;
        writeTlsObservations(this._mgr.path, map);
    }

    // One journal line per host per indicator: a route that redirects
    // somewhere the certificate gate did not accept is actionable (the
    // destination is wrong or unapproved), not a per-poll diagnostic.
    _logRedirectReject(host) {
        if (!host || this._loggedRedirectHosts.has(host))
            return;
        this._loggedRedirectHosts.add(host);
        log(`llama-swap-indicator: ${displayName(this._entry)}: `
            + `route redirected to ${host}, whose certificate is not `
            + 'trusted and was not accepted');
    }

    // Plaintext refusal is `true`. `resume` is an HTTPS host whose
    // unverified certificate this process already accepted: do not send,
    // or glib-networking will resume and skip the certificate handler.
    _refuseRoute(why) {
        if (!why || this._stopped)
            return false;
        if (why === 'resume')
            this._enterResumeBlocked();
        else
            this._enterBlocked();
        return true;
    }

    // The gate blocks this entry: stop every outbound path and render the
    // blocked state. Nothing is scheduled here; see the gate comment in
    // _pollOnce for how the block lifts. notice names what tripped the
    // gate (the plaintext default or the certificate reason), and kind
    // records which gate it was for the lift rules.
    _enterBlocked(notice, kind) {
        if (this._blocked)
            return;
        this._blocked = true;
        this._blockedKind = kind || 'plain';
        if (this._heartbeatId) {
            GLib.source_remove(this._heartbeatId);
            this._heartbeatId = null;
            this._heartbeatInterval = null;
        }
        if (this._repaintId) {
            GLib.source_remove(this._repaintId);
            this._repaintId = null;
        }
        if (this._stream) {
            this._stream.stop();
            this._stream = null;
        }
        this._stopLogs();
        // A blocked server reports nothing: drop any recorded proxy host.
        this._syncProxyRecord(null);
        this._status = null;
        // The approval notice takes the status row's place and replaces the
        // block and warning rows; the name and action rows stay. The name
        // goes gray: the entry is set aside until approved.
        this._syncBlockRows([]);
        // The multi-model render hides the name row; the blocked state
        // needs it back, naming the server the approval is about.
        this._nameItem.actor.visible = true;
        this._nameItem.label.set_text(displayName(this._entry));
        this._nameItem.label.style = NAME_STYLE_BLOCKED;
        this._statusItem.label.set_text(notice
            || 'This unencrypted network route needs your approval.');
        if (this._warningItem)
            this._warningItem.actor.visible = false;
        // The blocked state replaces the rows: the certificate warning
        // hides and the status row hands its gap to the approve row.
        this._syncTlsBadge();
        if (this._approveItem)
            this._approveItem.actor.visible = true;
        // The status row no longer carries its rendered status, so the next
        // render after the block lifts must not skip on the old signature.
        this._sig = null;
        this._iconFor('blocked');
    }

    // The gate no longer blocks (the key was removed, so the route is now
    // keyless): restore the rows and the loops. The poll that lifted the
    // block continues into its normal result path and refreshes the status
    // text; the repaint timer is the backstop for anything that does not.
    _exitBlocked() {
        this._blocked = false;
        this._nameItem.label.style = NAME_STYLE_NORMAL;
        this._statusItem.label.set_text('');
        if (this._warningItem)
            this._warningItem.actor.visible = true;
        if (this._approveItem)
            this._approveItem.actor.visible = false;
        this._retuneHeartbeat();
        if (!this._repaintId) {
            this._repaintId = this._mgr.addTimeout(15, () => {
                this._repaint();
                return true;
            });
        }
        if (this._serverUrl && urlParses(this._serverUrl) && !this._stream)
            this._startStream();
    }

    // The approval dialog's Shell shape, shared by both gates: the copy
    // and the confirm action differ, the dialog does not. The Shell's
    // ModalDialog, the same pattern the access dialog uses.
    _showTrustDialog(copy, onConfirm) {
        const dialog = new ModalDialog.ModalDialog();
        const content = new Dialog.MessageDialogContent({
            title: copy.heading,
            description: copy.body,
        });
        dialog.contentLayout.add_child(content);
        dialog.addButton({
            label: 'Cancel',
            action: () => dialog.close(),
            key: Clutter.KEY_Escape,
        });
        dialog.addButton({
            label: copy.confirm,
            action: () => {
                onConfirm();
                dialog.close();
            },
        });
        // A failed grab leaves the dialog unshown; destroy it so it does
        // not linger in the modal group.
        if (!dialog.open())
            dialog.destroy();
    }

    // The approval dialog for this entry's host, from the plaintext
    // gate's blocked menu. Confirming writes trusted-hosts, which is a
    // structural change: the manager's onChange rebuilds the panel and
    // the entry comes back unblocked.
    _openTrustDialog() {
        const host = hostFromUrl(this._serverUrl);
        if (!host)
            return;
        this._showTrustDialog(
            trustDialogCopy(host, `Server URL: ${this._serverUrl}`),
            () => this._addTrustedHost(host));
    }

    // Add the host to the trusted list, deduplicated case-insensitively.
    _addTrustedHost(host) {
        const list = readConfig(this._mgr.path).trustedHosts || [];
        const h = (host || '').toLowerCase();
        if (!h || isTrusted(h, list))
            return;
        writeConfig(this._mgr.path, { trustedHosts: [...list, h] });
    }

    // ---- certificate gate -------------------------------------------------

    // Forget after this process accepted the certificate. The live
    // handshake will not run again; the stored observation still has the
    // reason and the certificate fields.
    _enterResumeBlocked() {
        const host = hostFromUrl(this._serverUrl);
        const rec = readTlsObservations(this._mgr.path)[this._entry.id];
        const same = rec && rec.host === host ? rec : null;
        this._enterTlsBlocked({
            errors: same && same.flags ? same.flags : 1,
            cert: null,
            host,
            subject: same ? same.subject : null,
            issuer: same ? same.issuer : null,
            notAfter: same ? same.notAfter : null,
        });
    }

    // The plaintext block's state, with the certificate reason.
    _enterTlsBlocked(tls) {
        if (this._blocked)
            return;
        const host = hostFromUrl(this._serverUrl);
        if (!host) {
            // Nothing to approve: fall back to the plain failure.
            this._apply({ kind: 'down', url: this._serverUrl });
            return;
        }
        const info = tlsCertReason(tls.errors);
        const reason = info.reason || 'unknown error';
        const obs = tlsObservation(tls.errors, tls.cert, tls.host);
        this._tlsIssue = {
            reason,
            subject: obs.subject || tls.subject || null,
            issuer: obs.issuer || tls.issuer || null,
            notAfter: obs.notAfter || tls.notAfter || null,
        };
        // The notice breaks after the reason: St.Label's internal
        // ClutterText renders \n as a line break (single-line mode is
        // off), so the menu row shows the two sentences on two lines.
        this._enterBlocked(
            `Certificate not trusted (${reason}).\n`
            + 'This route needs your approval.',
            'tls');
        // One journal line per block, like the skipped-proxy line: a
        // blocked entry does not re-poll, so this cannot flood.
        log(`llama-swap-indicator: ${displayName(this._entry)}: `
            + `blocked: certificate not trusted (${reason}); `
            + 'approve the route in the server menu');
    }

    // The warning row for an approved host whose certificate still carries
    // a problem other than an unknown CA. Driven by the last observed
    // /running handshake, so a certificate that later becomes valid clears
    // the row. No row exists on a plain-HTTP entry (the plaintext badge is
    // a different one) or before the first certificate observation.
    _syncTlsBadge() {
        if (!this._tlsWarnItem)
            return;
        const info = tlsCertReason(this._tlsLastErrors);
        const show = !this._blocked && Boolean(info.badge);
        if (show)
            this._tlsWarnLabel.set_text(info.badge);
        this._tlsWarnItem.actor.visible = show;
        // A visible row below the status carries the gap to whatever
        // follows; the status row needs its own margin only when nothing
        // does (the blocked state's approve row counts).
        this._statusItem.style = this._dataRowStyle
            + (show || this._blocked ? '' : ' margin-bottom: 6px;');
    }

    // The certificate approval dialog for this entry's host, from the
    // certificate gate's blocked menu: it names the certificate the
    // handshake presented and what approving means. Confirming writes
    // trusted-hosts, the shared list, a structural change: the manager's
    // onChange rebuilds the panel and the entry comes back.
    _openTlsTrustDialog() {
        const host = hostFromUrl(this._serverUrl);
        if (!host)
            return;
        const issue = this._tlsIssue || {};
        // The shared trusted list: the certificate endorsement and the
        // plaintext approval are one host-level vouch.
        this._showTrustDialog(
            tlsTrustDialogCopy(host, `Server URL: ${this._serverUrl}`,
                { subject: issue.subject || null,
                  issuer: issue.issuer || null,
                  notAfter: issue.notAfter || null },
                issue.reason),
            () => this._addTrustedHost(host));
    }

    // Derive the new status from a poll result and render it. The status
    // object is the prev for the next poll's transitions and the unload source.
    _apply(info) {
        if (this._stopped || this._blocked)
            return;
        this._status = nextStatus(this._status, info, Date.now() / 1000);
        if (!this._status.models.some(m => m.busy))
            this._liveSlots.clear();
        this._syncLog();
        this._pruneUnloading();
        this._render();
        this._retuneHeartbeat();
    }

    // Apply one accepted stream snapshot: the display follows the stream at
    // once, and every in-flight poll attempt is superseded first, so a late
    // /running reply cannot overwrite the newer snapshot. The reconciliation
    // poll that follows fills in what a snapshot does not carry: metrics,
    // the proxy address, and transport, auth and HTTP errors.
    _applyStream(info) {
        if (this._stopped || this._blocked)
            return;
        this._pollGate.invalidate();
        this._status = nextStreamStatus(this._status, info,
            Date.now() / 1000);
        if (!this._status.models.some(m => m.busy))
            this._liveSlots.clear();
        this._syncLog();
        this._pruneUnloading();
        this._render();
        this._retuneHeartbeat();
        this._pollOnce();
    }

    // Render the current status (rows + icon) without deriving a new one.
    _render() {
        if (this._stopped || this._blocked || !this._status)
            return;
        this._syncTlsBadge();
        const rows = statusRows(this._status, displayName(this._entry),
            [...this._liveSlots.values()]);
        this._rows(rows);
        this._iconFor(rows.icon);
    }

    // ---- event stream ----------------------------------------------------

    // Open the server's /api/events connection; the key is re-read on every
    // (re)connect, so a key changed in the prefs is picked up on reconnect.
    // A 404 (older llama-swap) disables the stream, leaving plain polling.
    _startStream() {
        if (this._blocked)
            return;
        this._stream = new EventStream(this._serverUrl, {
            getKey: cb => getKey(this._entry.keySlot, cb),
            trustedHosts: this._mgr.trustedHosts,
            onBlocked: why => this._refuseRoute(why),
            addTimeout: (sec, cb) => this._mgr.addTimeout(sec, cb),
            onEvent: (type, data) => this._onStreamEvent(type, data),
            // The stream state sets the heartbeat interval on every change.
            // A close (server restart, network drop, revoked key) is the
            // fastest down signal there is, so a close polls at once to
            // find out instead of assuming the server is down.
            onOpen: () => {
                // The (re)connect's initial snapshot resyncs the server's
                // state and must apply even when it matches the last
                // signature; see ModelStatusTracker.
                this._snapshots.reset();
                this._retuneHeartbeat();
                this._triggerPoll();
            },
            onClose: () => {
                this._retuneHeartbeat();
                this._triggerPoll();
            },
            onUnsupported: () => {
                this._streamDisabled = true;
                this._retuneHeartbeat();
                log(`llama-swap-indicator: ${displayName(this._entry)}: `
                    + 'server has no /api/events; polling only');
            },
        });
        this._stream.start();
    }

    // Model status comes from the snapshots themselves; activity and
    // in-flight events still mean "re-read the metrics", rate-limited
    // because they fire per request.
    _onStreamEvent(type, data) {
        if (this._stopped)
            return;
        if (type === 'modelStatus') {
            this._noteModelStatusShape(modelStatusShapeOk(data));
            if (!this._modelStatusShapeOk)
                return;
            const info = this._snapshots.accept(data);
            if (info)
                this._applyStream(info);
            return;
        }
        if (type === 'activity' || type === 'inflight') {
            // inflight upserts/removals are request arrivals and completions,
            // activity fires after each request; either way, re-read metrics.
            if (type === 'inflight') {
                this._inflightIds = inflightUpdate(this._inflightIds, data);
                // Live state is per slot and cleared by the log stream, not
                // by inflight IDs: clearing here would blank the other
                // parallel sessions' rows until their next log line.
                if (!data || data.operation === 'snapshot')
                    return;
            }
            this._triggerPoll();
        }
    }

    // Remember whether modelStatus payloads are still arrays. The first
    // non-array drops the slow poll backstop and polls at once, so a shape
    // change is not stuck behind the 60 s timer. An array restores the
    // backstop; the snapshot that follows applies on its own.
    _noteModelStatusShape(ok) {
        if (this._modelStatusShapeOk === ok)
            return;
        this._modelStatusShapeOk = ok;
        this._retuneHeartbeat();
        if (ok)
            return;
        log(`llama-swap-indicator: ${displayName(this._entry)}: `
            + 'modelStatus payload is not an array; polling at the configured interval');
        this._triggerPoll();
    }

    // An API key changed in the prefs process (the manager dropped the
    // keyring cache first): poll at once so the new key is picked up without
    // waiting for the next scheduled poll.
    keyChanged() {
        this._stopLogs();
        this._syncLog();
        this._pollOnce();
    }

    _stopLogs() {
        for (const stream of this._logStreams.values())
            stream.stop();
        this._logStreams.clear();
        this._liveSlots.clear();
    }

    _syncLog() {
        // The log stream is an outbound route: never open one while the
        // gate blocks this entry (a late _apply could otherwise reach it).
        if (this._blocked) {
            this._stopLogs();
            return;
        }
        const ready = new Set(((this._status && this._status.models) || [])
            .filter(m => m.kind === 'ready' && m.model)
            .map(m => m.model));
        for (const [model, stream] of [...this._logStreams]) {
            if (!ready.has(model)) {
                stream.stop();
                this._logStreams.delete(model);
            }
        }
        for (const model of ready) {
            if (this._logStreams.has(model))
                continue;
            // ?no-history avoids the endpoint's buffered log replay. A timed
            // ignore window lost real prefill updates near connection startup.
            const url = `${this._serverUrl}/logs/stream/` +
                model.split('/').map(encodeURIComponent).join('/') + '?no-history';
            const stream = new LogStream(url, {
                getKey: cb => getKey(this._entry.keySlot, cb),
                addTimeout: (sec, cb) => this._mgr.addTimeout(sec, cb),
                onLine: line => this._onLogLine(model, line),
                trustedHosts: this._mgr.trustedHosts,
                onBlocked: why => this._refuseRoute(why),
            });
            this._logStreams.set(model, stream);
            stream.start();
        }
    }

    _onLogLine(model, line) {
        if (this._stopped || this._blocked || !this._status)
            return;
        // Live state belongs to a busy model only; idle ones are dropped.
        const m = this._status.models.find(x => x.model === model);
        if (!m || !m.busy)
            return;
        const signal = logState(line);
        if (!signal)
            return;
        const now = Date.now() / 1000;
        const key = `${model}|${signal.id}`;
        if (signal.end) {
            this._liveSlots.delete(key);
        } else if (signal.start) {
            // The slot took a new task: its progress starts from zero.
            this._liveSlots.set(key, { model,
                phase: 'prefill', progress: null, rate: null, at: now });
        } else {
            const prev = this._liveSlots.get(key);
            // Once prefill is complete, another old progress line must not
            // move this slot backwards.
            if (signal.phase === 'prefill'
                && prev && prev.phase === 'generating')
                return;
            this._liveSlots.set(key, {
                model,
                phase: signal.phase,
                progress: signal.phase === 'prefill' ? signal.progress : null,
                rate: signal.phase === 'generating'
                    ? (signal.rate || (prev && prev.rate) || null) : null,
                at: now,
            });
        }
        // Working slots emit every few seconds; a slot whose lines stop
        // (finished during a stream gap, so no release line arrived) drops
        // out after a window.
        for (const [id, entry] of [...this._liveSlots]) {
            if (now - entry.at > 20)
                this._liveSlots.delete(id);
        }
        this._status = touch(this._status, now);
        this._render();
    }

    // Age the "last activity" text without a network round trip.
    _repaint() {
        if (this._stopped || !this._status)
            return;
        this._status = touch(this._status, Date.now() / 1000);
        this._render();
    }

    _rows(rows) {
        if (this._stopped)
            return;
        // Serialize the whole rows object: every field, present and future,
        // participates in the skip, so a new field cannot silently fail to
        // redraw. The rows are plain data; serialization is deterministic.
        // The pending-unload set joins the signature because it changes how
        // a chip renders without any change to the rows themselves.
        const sig = JSON.stringify(rows)
            + '|' + [...this._unloading].sort().join(',');
        if (sig === this._sig)
            return;
        this._sig = sig;
        if (rows.blocks) {
            // Every block header reads "Name: model", so the separate
            // server-name row hides.
            this._nameItem.actor.visible = false;
            this._syncBlockRows(rows.blocks);
            this._statusItem.actor.visible = false;
            return;
        }
        this._nameItem.actor.visible = true;
        this._nameItem.label.set_text(rows.nameLine);
        this._syncBlockRows([]);
        this._statusItem.actor.visible = true;
        this._statusItem.label.set_text(rows.statusLine);
    }

    // Rebuilt wholesale on every change; the rows signature in _rows keeps
    // that rare.
    _syncBlockRows(blocks) {
        const want = blocks || [];
        while (this._blockItems.length > 0)
            this._blockItems.pop().destroy();
        if (!want.length)
            return;
        // The gap the (hidden) status row would have carried, on the last
        // row of the last block; same rule _syncTlsBadge applies.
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
            const headerRow = this._makeDataRow(block.header);
            headerRow.label.style = NAME_STYLE_NORMAL;
            if (i === 0)
                headerRow.style = this._dataRowStyle + ' margin-top: 6px;';
            add(headerRow);
            // With two or more live slots the one-row-per-slot lines replace
            // the status line, whose joined text would only repeat them.
            if (!block.sessionRows)
                add(this._makeDataRow(block.statusLine));
            (block.sessionRows || []).forEach(text =>
                add(this._makeDataRow(text)));
            add(this._makeUnloadChip(block.model, block.unloadable));
        });
        if (gap && this._blockItems.length) {
            const last = this._blockItems[this._blockItems.length - 1];
            last.style = (last.style || '') + ' margin-bottom: 6px;';
        }
    }

    // The wrapping row stays inert so only the chip highlights, and it never
    // emits 'activate', so the menu stays open on click.
    _makeUnloadChip(model, enabled) {
        const { label: text, active } = unloadChip(model, enabled,
            this._unloading.has(model));
        const item = new PopupMenu.PopupBaseMenuItem(
            { activate: false, can_focus: false, hover: false });
        item.track_hover = false;
        const chip = new St.BoxLayout({
            style: active ? CHIP_STYLE : CHIP_DISABLED_STYLE,
            reactive: active,
            track_hover: active,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        const label = new St.Label({
            text,
            x_expand: true,
            y_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        label.clutter_text.x_expand = true;
        label.clutter_text.x_align = Clutter.ActorAlign.CENTER;
        if (!active)
            label.style = CHIP_DISABLED_LABEL_STYLE;
        chip.add_child(label);
        if (active) {
            const click = new Clutter.ClickAction({ enabled: true });
            click.connect('clicked', () => this._unloadModel(model));
            chip.add_action(click);
            chip.connect('notify::hover', () => {
                chip.style = chip.hover ? CHIP_HOVER_STYLE : CHIP_STYLE;
            });
        }
        item.add_child(chip);
        // Compact padding like the data rows; the theme's default would
        // float the chip in extra vertical space.
        item.style = this._dataRowStyle + ' margin-top: 3px;';
        return item;
    }

    // A read-only, full-contrast, centered data row (name, status, and the
    // parallel-session rows share this look). Two traps:
    // - activate:false instead of the shell's reactive:false read-only
    //   pattern: reactive:false makes St add :insensitive, and the theme
    //   paints insensitive menu items muted.
    // - Centering needs x_expand on the label and its internal ClutterText
    //   plus x_align CENTER: the box layout only hands extra width to
    //   expanding children.
    _makeDataRow(text) {
        const item = new PopupMenu.PopupMenuItem(text, this._readOnly);
        item.track_hover = false;
        item.style = this._dataRowStyle;
        item.label.x_expand = true;
        item.label.clutter_text.x_expand = true;
        item.label.clutter_text.x_align = Clutter.ActorAlign.CENTER;
        return item;
    }

    // A read-only, centered warning row (icon + label) for the route
    // badges: the plaintext badge is static, the certificate badge's label
    // is set per observation. Both gates share the look so the two rows
    // cannot drift.
    _makeWarningRow(text) {
        const item = new PopupMenu.PopupBaseMenuItem(this._readOnly);
        item.track_hover = false;
        item.style = this._dataRowStyle
            + ' margin-bottom: 6px; color: #cd9309;';
        const badge = new St.BoxLayout({
            x_expand: true,
            x_align: Clutter.ActorAlign.CENTER,
            style: 'spacing: 4px;',
        });
        badge.add_child(new St.Icon({
            icon_name: 'dialog-warning-symbolic',
            icon_size: 14,
            y_align: Clutter.ActorAlign.CENTER,
        }));
        const label = new St.Label({
            text: text || '',
            y_align: Clutter.ActorAlign.CENTER,
        });
        badge.add_child(label);
        item.add_child(badge);
        return { item, label };
    }

    _iconFor(state) {
        if (this._stopped)
            return;
        if (this._iconState === state)
            return;
        this._iconState = state;
        // a real state change (idle, down, loading, ready, busy): worth a
        // journal line, unlike the per-minute aging text in _rows
        log(`llama-swap-indicator: ${displayName(this._entry)}: icon ${state}`);
        const file = GLib.build_filenamev(
            [this._mgr.path, 'icons', `llama-${state}.svg`]);
        if (!this._icons[state])
            this._icons[state] = Gio.FileIcon.new(Gio.File.new_for_path(file));
        this._icon.set_gicon(this._icons[state]);
    }
}

// ---- the extension / manager --------------------------------------------

export default class LlamaSwapIndicator extends Extension {
    enable() {
        // Drop all cached keys: the prefs dialog writes them from another
        // process, and disable/enable does not reset this cache.
        invalidate();
        this._indicators = [];
        this._configureButton = null;
        this._configureKey = null;
        this._configureAddId = null;
        this._configureSetId = null;
        this._configureAddServer = null;
        this._configureSettings = null;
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

    // The fallback icon shown when no server is enabled: a way back into the
    // prefs from the panel so the tool always recovers itself.
    _buildConfigureButton() {
        const { button, icon } = makeButton('llama-swap');
        const file = GLib.build_filenamev([this.path, 'icons', 'llama-idle.svg']);
        icon.set_gicon(Gio.FileIcon.new(Gio.File.new_for_path(file)));

        const menu = button.menu;
        const addServer = new PopupMenu.PopupMenuItem('Add server\u2026');
        this._configureAddId = addServer.connect('activate',
            () => this.openPreferences());
        menu.addMenuItem(addServer);
        const settings = new PopupMenu.PopupMenuItem('Settings');
        this._configureSetId = settings.connect('activate',
            () => this.openPreferences());
        menu.addMenuItem(settings);

        this._configureKey = `${NAME}:configure`;
        Main.panel.addToStatusArea(this._configureKey, button, 1, 'right');
        this._configureButton = button;
        this._configureAddServer = addServer;
        this._configureSettings = settings;
    }

    // Disconnect the row handlers, then remove the button. The rows
    // are children of that button and go with it.
    _destroyConfigureButton() {
        if (this._configureAddServer && this._configureAddId)
            this._configureAddServer.disconnect(this._configureAddId);
        if (this._configureSettings && this._configureSetId)
            this._configureSettings.disconnect(this._configureSetId);
        this._configureAddServer = null;
        this._configureAddId = null;
        this._configureSettings = null;
        this._configureSetId = null;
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
    spawn(cmd, args) {
        try {
            const proc = Gio.Subprocess.new([cmd].concat(args),
                Gio.SubprocessFlags.STDOUT_SILENCE |
                Gio.SubprocessFlags.STDERR_SILENCE);
            proc.communicate_utf8_async(null, null, () => {});
        } catch (e) {
            logError(e, 'llama-swap-indicator spawn');
        }
    }

    addTimeout(interval, cb) {
        return GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, interval, cb);
    }
}
